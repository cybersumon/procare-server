import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { PAYMENT_COLLECTION, PAYMENT_CURRENCY } from "./payments.js";

export const RECONCILIATION_COLLECTION = "reconciliation_actions";

export type ReconciliationActionType =
  | "note"
  | "retry_verification"
  | "exclude_from_revenue"
  | "include_in_revenue"
  | "resolve";

export interface ReconciliationActionDocument {
  _id: ObjectId;
  paymentId: ObjectId;
  action: ReconciliationActionType;
  reason: string;
  actorId: ObjectId;
  previousState: {
    paymentStatus: string | null;
    reconciliationRequired: boolean;
    reconciliationNote: string | null;
  };
  createdAt: Date;
}

export const reconciliationActionSchema = z
  .object({
    action: z.enum([
      "note",
      "retry_verification",
      "exclude_from_revenue",
      "include_in_revenue",
      "resolve",
    ]),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

export function serializeReconciliationAction(doc: ReconciliationActionDocument) {
  return {
    id: String(doc._id),
    paymentId: String(doc.paymentId),
    action: doc.action,
    reason: doc.reason,
    actorId: String(doc.actorId),
    previousState: doc.previousState,
    createdAt: doc.createdAt,
  };
}

/**
 * Reconciliation-required transaction শনাক্তকরণ।
 * - reconciliationRequired flag
 * - paymentStatus "review"
 * - amount/currency mismatch বা duplicate gateway tranId
 */
export function buildReconciliationFilter(): Record<string, unknown> {
  return {
    $or: [
      { reconciliationRequired: true },
      { paymentStatus: "review" },
    ],
  };
}

/** Amount/currency mismatch শনাক্ত — appointment fee-এর সাথে তুলনা। */
export function detectAmountMismatch(
  payment: Record<string, unknown>,
  appointment: Record<string, unknown> | null,
): string | null {
  if (!appointment) return "Appointment record missing.";
  const paymentAmount = Number(payment.amount);
  const appointmentFee = Number(appointment.fee);
  if (!Number.isFinite(paymentAmount) || !Number.isFinite(appointmentFee)) {
    return "Amount data unavailable.";
  }
  if (Math.abs(paymentAmount - appointmentFee) >= 0.01) {
    return `Amount mismatch: payment ${paymentAmount} vs appointment fee ${appointmentFee}.`;
  }
  if (payment.currency !== PAYMENT_CURRENCY) {
    return `Currency mismatch: ${String(payment.currency)} vs ${PAYMENT_CURRENCY}.`;
  }
  return null;
}

/** Duplicate gateway tranId শনাক্ত — একই tranId একাধিক payment-এ। */
export async function findDuplicateTranIds(
  db: Db,
  tranId: string,
  excludePaymentId: ObjectId,
): Promise<ObjectId[]> {
  const duplicates = await db
    .collection(PAYMENT_COLLECTION)
    .find(
      { tranId, _id: { $ne: excludePaymentId } },
      { projection: { _id: 1 } },
    )
    .toArray();
  return duplicates.map((doc) => doc._id as ObjectId);
}

/**
 * Reconciliation action প্রয়োগ — admin-only, mandatory reason সহ।
 * কখনোই gateway verification ছাড়া paymentStatus "paid" করে না।
 */
export async function applyReconciliationAction(
  db: Db,
  params: {
    payment: Record<string, unknown>;
    action: ReconciliationActionType;
    reason: string;
    actorId: ObjectId;
  },
): Promise<{ ok: true; action: ReconciliationActionDocument } | { ok: false; reason: string }> {
  await ensureReconciliationIndexes(db);
  const payments = db.collection(PAYMENT_COLLECTION);
  const paymentId = params.payment._id as ObjectId;
  const now = new Date();

  const previousState = {
    paymentStatus:
      typeof params.payment.paymentStatus === "string" ? params.payment.paymentStatus : null,
    reconciliationRequired: Boolean(params.payment.reconciliationRequired),
    reconciliationNote:
      typeof params.payment.reconciliationNote === "string"
        ? params.payment.reconciliationNote
        : null,
  };

  const update: Record<string, unknown> = { updatedAt: now };

  if (params.action === "note") {
    update.reconciliationNote = params.reason;
  } else if (params.action === "exclude_from_revenue") {
    update.reconciliationRequired = true;
    update.reconciliationNote = params.reason;
  } else if (params.action === "include_in_revenue") {
    // শুধু verified paid payment-ই revenue-তে ফেরত যেতে পারে।
    if (
      params.payment.paymentStatus !== "paid" ||
      typeof params.payment.valId !== "string" ||
      !params.payment.valId ||
      !(params.payment.validatedAt instanceof Date)
    ) {
      return {
        ok: false,
        reason: "Only a gateway-verified paid transaction can be included in revenue.",
      };
    }
    update.reconciliationRequired = false;
    update.reconciliationNote = params.reason;
  } else if (params.action === "resolve") {
    update.reconciliationRequired = false;
    update.reconciliationNote = params.reason;
  } else if (params.action === "retry_verification") {
    // Retry শুধু note হিসেবে রেকর্ড — actual gateway verification আলাদা endpoint-এ।
    update.reconciliationNote = params.reason;
  }

  // কখনোই gateway verification ছাড়া paymentStatus "paid" করা যাবে না।
  if (update.paymentStatus === "paid") {
    return { ok: false, reason: "Reconciliation cannot mark an unverified transaction as paid." };
  }

  await payments.updateOne({ _id: paymentId }, { $set: update });

  const actionDoc: ReconciliationActionDocument = {
    _id: new ObjectId(),
    paymentId,
    action: params.action,
    reason: params.reason,
    actorId: params.actorId,
    previousState,
    createdAt: now,
  };
  await db
    .collection<ReconciliationActionDocument>(RECONCILIATION_COLLECTION)
    .insertOne(actionDoc);

  return { ok: true, action: actionDoc };
}

let reconciliationIndexesPromise: Promise<void> | undefined;

export function ensureReconciliationIndexes(db: Db): Promise<void> {
  reconciliationIndexesPromise ??= Promise.all([
    db
      .collection(RECONCILIATION_COLLECTION)
      .createIndex({ paymentId: 1, createdAt: -1 }),
    db
      .collection(RECONCILIATION_COLLECTION)
      .createIndex({ createdAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      reconciliationIndexesPromise = undefined;
      throw error;
    });

  return reconciliationIndexesPromise;
}
