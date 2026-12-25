import { ObjectId, type Db, type MongoClient } from "mongodb";
import { z } from "zod";

import { PAYMENT_COLLECTION, PAYMENT_CURRENCY } from "./payments.js";
import { formatMinor, toMinor } from "./money.js";

export const REFUND_COLLECTION = "refunds";

export type RefundStatus =
  | "pending"
  | "approved"
  | "processing"
  | "completed"
  | "rejected"
  | "failed";

export interface RefundDocument {
  _id: ObjectId;
  refundReference: string;
  paymentId: ObjectId;
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorId: ObjectId;
  facilityId: ObjectId | null;
  amountMinor: number;
  currency: string;
  reason: string;
  status: RefundStatus;
  requestedBy: ObjectId;
  reviewedBy: ObjectId | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  /** Gateway execution evidence — না থাকলে completed চিহ্নিত করা হয় না। */
  gatewayRefundId: string | null;
  /** স্বাধীনভাবে যাচাই করা provider evidence — completed-এর একমাত্র ভিত্তি। */
  providerEvidence: RefundProviderEvidence | null;
  /** Reservation release একবারই হয়েছে কিনা — duplicate release প্রতিরোধ। */
  reservationReleased?: boolean;
  completedAt: Date | null;
  failureReason: string | null;
  history: Array<{
    status: RefundStatus;
    at: Date;
    by: string | null;
    note: string | null;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export const refundRequestSchema = z
  .object({
    paymentId: z.string().trim().refine(ObjectId.isValid, "Invalid paymentId."),
    amount: z.coerce.number().positive().max(1_000_000),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/**
 * Refund-এর provider/gateway verification evidence।
 * Admin-এর লেখা reference একা কখনোই verified evidence নয় — এই record
 * স্বাধীনভাবে provider verification থেকে তৈরি হয়।
 */
export interface RefundProviderEvidence {
  provider: string;
  providerRefundId: string;
  verifiedAt: Date;
  verifiedBy: string;
  rawStatus: string;
}

/** Refund-এর manual/provider processing অবস্থা — completed নয়। */
export const REFUND_MANUAL_PROCESSING_NOTE =
  "Provider refund verification unavailable. Refund remains in manual/provider processing until independently verified.";

export const refundReviewSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/**
 * Admin refund status transition — শুধু `processing` বা `failed`।
 *
 * `completed` ইচ্ছাকৃতভাবে এখানে নেই: কোনো trusted SSLCommerz refund verification
 * integration না থাকায় client-supplied evidence কখনোই স্বাধীন provider verification
 * হিসেবে গ্রহণযোগ্য নয়। Refund `processing`-এ manual/provider processing অবস্থায় থাকে।
 */
export const refundTransitionSchema = z
  .object({
    status: z.enum(["processing", "failed"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/** Trusted provider verification integration আছে কিনা — না থাকলে completed নিষ্ক্রিয়। */
export const REFUND_PROVIDER_VERIFICATION_AVAILABLE = false;

export function generateRefundReference(now = new Date()): string {
  const year = now.getUTCFullYear();
  const random = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `PRC-RFD-${year}-${random}`;
}

export function serializeRefund(doc: RefundDocument) {
  return {
    id: String(doc._id),
    refundReference: doc.refundReference,
    paymentId: String(doc.paymentId),
    appointmentId: String(doc.appointmentId),
    amount: formatMinor(doc.amountMinor),
    currency: doc.currency,
    reason: doc.reason,
    status: doc.status,
    reviewedAt: doc.reviewedAt,
    reviewNote: doc.reviewNote,
    gatewayRefundId: doc.gatewayRefundId,
    providerVerified: Boolean(doc.providerEvidence),
    providerEvidence: doc.providerEvidence
      ? {
          provider: doc.providerEvidence.provider,
          providerRefundId: doc.providerEvidence.providerRefundId,
          verifiedAt: doc.providerEvidence.verifiedAt,
          rawStatus: doc.providerEvidence.rawStatus,
        }
      : null,
    completedAt: doc.completedAt,
    failureReason: doc.failureReason,
    history: doc.history,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Refundable balance = verified paid amount − (pending/approved/processing/completed refunds)। */
export async function computeRefundableMinor(
  db: Db,
  payment: Record<string, unknown>,
): Promise<number> {
  const paidMinor = toMinor(Number(payment.amount));
  const paymentId = payment._id as ObjectId;
  const activeRefunds = await db
    .collection<RefundDocument>(REFUND_COLLECTION)
    .find({
      paymentId,
      status: { $in: ["pending", "approved", "processing", "completed"] },
    })
    .toArray();
  const reserved = activeRefunds.reduce((sum, refund) => sum + refund.amountMinor, 0);
  return Math.max(0, paidMinor - reserved);
}

/** Refund eligibility — শুধু verified paid payment। */
export function isRefundEligiblePayment(payment: Record<string, unknown>): boolean {
  return (
    payment.paymentStatus === "paid" &&
    typeof payment.valId === "string" &&
    payment.valId.length > 0 &&
    payment.validatedAt instanceof Date &&
    payment.currency === PAYMENT_CURRENCY &&
    Number(payment.amount) > 0
  );
}

/**
 * Refund request তৈরি — transaction-safe ও concurrency-safe।
 *
 * Reservation (payment.refundReservedMinor increment) এবং refund record insertion
 * একই MongoDB transaction-এ হয়। তাই insert ব্যর্থ হলে reservation স্বয়ংক্রিয়ভাবে
 * rollback হয় — কোনো orphaned reservation থাকে না।
 *
 * Idempotency: একই payment-এ একই amount+reason-এর একটি active (pending/approved/
 * processing) request থাকলে সেটিই ফেরত দিই — duplicate record তৈরি হয় না।
 */
export async function createRefundRequest(
  db: Db,
  params: {
    payment: Record<string, unknown>;
    amountMinor: number;
    reason: string;
    requestedBy: ObjectId;
  },
): Promise<{ ok: true; refund: RefundDocument } | { ok: false; reason: string }> {
  await ensureRefundIndexes(db);
  const payments = db.collection(PAYMENT_COLLECTION);
  const refunds = db.collection<RefundDocument>(REFUND_COLLECTION);
  const paymentId = params.payment._id as ObjectId;
  const now = new Date();

  // Idempotent retry — একই request আগেই নেওয়া হলে বিদ্যমান record ফেরত দিই।
  const duplicate = await refunds.findOne({
    paymentId,
    amountMinor: params.amountMinor,
    reason: params.reason,
    status: { $in: ["pending", "approved", "processing"] },
  });
  if (duplicate) return { ok: true, refund: duplicate };

  const paidMinor = toMinor(Number(params.payment.amount));
  const doc: RefundDocument = {
    _id: new ObjectId(),
    refundReference: generateRefundReference(now),
    paymentId,
    appointmentId: params.payment.appointmentId as ObjectId,
    patientId: params.payment.patientId as ObjectId,
    doctorId: params.payment.doctorId as ObjectId,
    facilityId:
      params.payment.facilityId instanceof ObjectId ? params.payment.facilityId : null,
    amountMinor: params.amountMinor,
    currency: PAYMENT_CURRENCY,
    reason: params.reason,
    status: "pending",
    requestedBy: params.requestedBy,
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
    gatewayRefundId: null,
    providerEvidence: null,
    completedAt: null,
    failureReason: null,
    history: [{ status: "pending", at: now, by: String(params.requestedBy), note: null }],
    createdAt: now,
    updatedAt: now,
  };

  const client = db.client;
  const session = client.startSession();
  let outcome: { ok: true; refund: RefundDocument } | { ok: false; reason: string } = {
    ok: false,
    reason: "Refund request could not be completed.",
  };
  try {
    await session.withTransaction(async () => {
      // Atomic reservation: শর্তসহ increment — refundable balance ছাড়ানো যায় না।
      const reservation = await payments.updateOne(
        {
          _id: paymentId,
          paymentStatus: "paid",
          $expr: {
            $lte: [
              { $add: [{ $ifNull: ["$refundReservedMinor", 0] }, params.amountMinor] },
              paidMinor,
            ],
          },
        },
        {
          $inc: { refundReservedMinor: params.amountMinor },
          $set: { updatedAt: now },
        },
        { session },
      );

      if (reservation.matchedCount !== 1) {
        outcome = { ok: false, reason: "Refund amount exceeds the refundable balance." };
        return;
      }

      await refunds.insertOne(doc, { session });
      outcome = { ok: true, refund: doc };
    });
  } finally {
    await session.endSession();
  }

  return outcome;
}

/** Refund status transition — অনুমোদিত রূপান্তর যাচাই। */
export function canTransitionRefundStatus(
  current: RefundStatus,
  next: RefundStatus,
): boolean {
  if (current === "pending" && (next === "approved" || next === "rejected")) return true;
  if (current === "approved" && (next === "processing" || next === "failed")) return true;
  if (current === "processing" && (next === "completed" || next === "failed")) return true;
  return false;
}

/**
 * Refund transition প্রয়োগ — transaction-safe, history সহ।
 *
 * `completed` শুধু trusted provider verification integration থেকে অনুমোদিত।
 * বর্তমানে এমন integration নেই (`REFUND_PROVIDER_VERIFICATION_AVAILABLE = false`),
 * তাই `completed` সব পথে প্রত্যাখ্যাত — refund `processing`-এ manual/provider
 * processing অবস্থায় থাকে। Client-supplied evidence কখনোই গ্রহণ করা হয় না।
 *
 * Status update এবং reservation release একই transaction-এ হয়; `reservationReleased`
 * atomic filter duplicate release ঠেকায়।
 */
export async function transitionRefund(
  db: Db,
  refundId: ObjectId,
  next: RefundStatus,
  actorId: ObjectId | null,
  options: { note?: string } = {},
): Promise<{ ok: true; refund: RefundDocument } | { ok: false; reason: string }> {
  await ensureRefundIndexes(db);
  const refunds = db.collection<RefundDocument>(REFUND_COLLECTION);
  const payments = db.collection(PAYMENT_COLLECTION);

  // Trusted provider verification ছাড়া completed কখনোই নয়।
  if (next === "completed" && !REFUND_PROVIDER_VERIFICATION_AVAILABLE) {
    return {
      ok: false,
      reason:
        "Refund completion requires trusted provider verification, which is not available. Keep the refund in manual/provider processing.",
    };
  }

  const existing = await refunds.findOne({ _id: refundId });
  if (!existing) return { ok: false, reason: "Refund not found." };
  if (!canTransitionRefundStatus(existing.status, next)) {
    return { ok: false, reason: `Cannot transition refund from ${existing.status} to ${next}.` };
  }

  const now = new Date();
  const update: Record<string, unknown> = {
    status: next,
    updatedAt: now,
  };
  if (next === "approved" || next === "rejected") {
    update.reviewedBy = actorId;
    update.reviewedAt = now;
    update.reviewNote = options.note ?? null;
  }
  if (next === "failed") {
    update.failureReason = options.note ?? "Refund processing failed.";
  }

  const releasesReservation = next === "rejected" || next === "failed";
  const filter: Record<string, unknown> = { _id: refundId, status: existing.status };
  // Reservation আগেই release হয়ে থাকলে দ্বিতীয়বার release হবে না।
  if (releasesReservation) filter.reservationReleased = { $ne: true };
  if (releasesReservation) update.reservationReleased = true;

  const client = db.client;
  const session = client.startSession();
  let outcome: { ok: true; refund: RefundDocument } | { ok: false; reason: string } = {
    ok: false,
    reason: "Refund state changed concurrently.",
  };
  try {
    await session.withTransaction(async () => {
      const result = await refunds.findOneAndUpdate(
        filter,
        {
          $set: update,
          $push: {
            history: {
              status: next,
              at: now,
              by: actorId ? String(actorId) : null,
              note: options.note ?? null,
            },
          },
        },
        { returnDocument: "after", session },
      );

      if (!result) {
        outcome = { ok: false, reason: "Refund state changed concurrently." };
        return;
      }

      // Rejected/failed refund-এর reserved amount ঠিক একবারই ফিরিয়ে দিই — একই transaction-এ।
      if (releasesReservation) {
        await payments.updateOne(
          { _id: existing.paymentId },
          { $inc: { refundReservedMinor: -existing.amountMinor } },
          { session },
        );
      }

      outcome = { ok: true, refund: result };
    });
  } finally {
    await session.endSession();
  }

  return outcome;
}

let refundIndexesPromise: Promise<void> | undefined;

export function ensureRefundIndexes(db: Db): Promise<void> {
  refundIndexesPromise ??= Promise.all([
    db.collection(REFUND_COLLECTION).createIndex({ refundReference: 1 }, { unique: true }),
    db.collection(REFUND_COLLECTION).createIndex({ paymentId: 1, createdAt: -1 }),
    db.collection(REFUND_COLLECTION).createIndex({ patientId: 1, createdAt: -1 }),
    db.collection(REFUND_COLLECTION).createIndex({ status: 1, createdAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      refundIndexesPromise = undefined;
      throw error;
    });

  return refundIndexesPromise;
}
