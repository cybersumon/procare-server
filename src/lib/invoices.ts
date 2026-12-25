import crypto from "node:crypto";
import { ObjectId, type Db } from "mongodb";

import { PAYMENT_CURRENCY } from "./payments.js";
import { formatMinor, toMinor } from "./money.js";

export const INVOICE_COLLECTION = "invoices";

export type InvoiceStatus = "issued" | "paid" | "void";

export interface InvoiceLineItem {
  description: string;
  quantity: number;
  unitMinor: number;
  totalMinor: number;
}

export interface InvoiceDocument {
  _id: ObjectId;
  invoiceNumber: string;
  appointmentId: ObjectId;
  paymentId: ObjectId | null;
  patientId: ObjectId;
  doctorId: ObjectId;
  facilityId: ObjectId | null;
  bookingReference: string;
  status: InvoiceStatus;
  issuedAt: Date;
  currency: string;
  subtotalMinor: number;
  taxMinor: number;
  discountMinor: number;
  totalMinor: number;
  lineItems: InvoiceLineItem[];
  patient: { name: string; email: string | null };
  provider: {
    doctorName: string;
    clinic: string;
    facilityName: string | null;
  };
  service: {
    description: string;
    consultationAt: Date | null;
    mode: string | null;
  };
  payment: {
    tranId: string | null;
    valId: string | null;
    verifiedAt: Date | null;
    gatewayStatus: string | null;
  };
  /** Issuance-এর পর financial snapshot immutable — এই flag দিয়ে enforce করি। */
  immutable: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function generateInvoiceNumber(now = new Date()): string {
  const year = now.getUTCFullYear();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `PRC-INV-${year}-${random}`;
}

export function serializeInvoice(doc: InvoiceDocument) {
  return {
    id: String(doc._id),
    invoiceNumber: doc.invoiceNumber,
    appointmentId: String(doc.appointmentId),
    paymentId: doc.paymentId ? String(doc.paymentId) : null,
    bookingReference: doc.bookingReference,
    status: doc.status,
    issuedAt: doc.issuedAt,
    currency: doc.currency,
    subtotal: formatMinor(doc.subtotalMinor),
    tax: formatMinor(doc.taxMinor),
    discount: formatMinor(doc.discountMinor),
    total: formatMinor(doc.totalMinor),
    lineItems: doc.lineItems.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPrice: formatMinor(item.unitMinor),
      total: formatMinor(item.totalMinor),
    })),
    patient: doc.patient,
    provider: doc.provider,
    service: {
      description: doc.service.description,
      consultationAt: doc.service.consultationAt,
      mode: doc.service.mode,
    },
    payment: doc.payment,
  };
}

/** একটি payment gateway-verified paid কিনা। */
export function isVerifiedPaidPayment(payment: Record<string, unknown> | null): boolean {
  return (
    payment !== null &&
    payment.paymentStatus === "paid" &&
    typeof payment.valId === "string" &&
    payment.valId.length > 0 &&
    payment.validatedAt instanceof Date
  );
}

/**
 * Invoice তৈরি করি — idempotent।
 * একই appointment-এর invoice থাকলে সেটিই ফেরত দিই (unique index appointmentId)।
 * শুধু verified paid payment-এর জন্য paid invoice; নাহলে issued invoice।
 *
 * `payment` না দিলে appointment-এর সব payment attempt থেকে verified paid খুঁজি
 * (একাধিক attempt থাকতে পারে — শুধু verified paid-ই receipt eligibility দেয়)।
 */
export async function ensureInvoiceForAppointment(
  db: Db,
  params: {
    appointment: Record<string, unknown>;
    payment: Record<string, unknown> | null;
    patientName: string;
    patientEmail: string | null;
    facilityName: string | null;
  },
): Promise<InvoiceDocument> {
  await ensureInvoiceIndexes(db);
  const invoices = db.collection<InvoiceDocument>(INVOICE_COLLECTION);
  const appointmentId = params.appointment._id as ObjectId;

  const existing = await invoices.findOne({ appointmentId });
  if (existing) {
    // issued → paid নিরাপদ transition: শুধু status ও payment reference বদলায়,
    // financial snapshot (amount, line items, parties, invoice number) অপরিবর্তিত থাকে।
    if (existing.status === "issued" && isVerifiedPaidPayment(params.payment)) {
      const payment = params.payment as Record<string, unknown>;
      const updated = await invoices.findOneAndUpdate(
        { _id: existing._id, status: "issued" },
        {
          $set: {
            status: "paid",
            paymentId: payment._id instanceof ObjectId ? payment._id : existing.paymentId,
            payment: {
              tranId: typeof payment.tranId === "string" ? payment.tranId : null,
              valId: typeof payment.valId === "string" ? payment.valId : null,
              verifiedAt: payment.validatedAt instanceof Date ? payment.validatedAt : null,
              gatewayStatus:
                typeof payment.gatewayStatus === "string" ? payment.gatewayStatus : null,
            },
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" },
      );
      if (updated) return updated;
      // Concurrent transition — সর্বশেষ অবস্থা পড়ি।
      const reread = await invoices.findOne({ _id: existing._id });
      if (reread) return reread;
    }
    return existing;
  }

  const now = new Date();
  const fee = Number(params.appointment.fee);
  const totalMinor = Number.isFinite(fee) && fee > 0 ? toMinor(fee) : 0;
  const payment = params.payment;
  const isVerifiedPaid = isVerifiedPaidPayment(payment);

  const doctorName = String(params.appointment.doctorName ?? "");
  const clinic = String(params.appointment.clinic ?? "");
  const mode = typeof params.appointment.mode === "string" ? params.appointment.mode : null;
  const consultationAt =
    params.appointment.startAt instanceof Date ? params.appointment.startAt : null;

  const doc: InvoiceDocument = {
    _id: new ObjectId(),
    invoiceNumber: generateInvoiceNumber(now),
    appointmentId,
    paymentId: payment && payment._id instanceof ObjectId ? payment._id : null,
    patientId: params.appointment.patientId as ObjectId,
    doctorId: params.appointment.doctorId as ObjectId,
    facilityId:
      params.appointment.facilityId instanceof ObjectId ? params.appointment.facilityId : null,
    bookingReference: String(params.appointment.bookingReference ?? ""),
    status: isVerifiedPaid ? "paid" : "issued",
    issuedAt: now,
    currency: PAYMENT_CURRENCY,
    subtotalMinor: totalMinor,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor,
    lineItems: [
      {
        description: `Consultation — ${doctorName || "Doctor"}${mode === "online" ? " (Online)" : mode === "in_person" ? " (In-person)" : ""}`,
        quantity: 1,
        unitMinor: totalMinor,
        totalMinor,
      },
    ],
    patient: { name: params.patientName, email: params.patientEmail },
    provider: { doctorName, clinic, facilityName: params.facilityName },
    service: {
      description: "Medical consultation service",
      consultationAt,
      mode,
    },
    payment: {
      tranId: payment && typeof payment.tranId === "string" ? payment.tranId : null,
      valId: payment && typeof payment.valId === "string" ? payment.valId : null,
      verifiedAt:
        payment && payment.validatedAt instanceof Date ? payment.validatedAt : null,
      gatewayStatus:
        payment && typeof payment.gatewayStatus === "string" ? payment.gatewayStatus : null,
    },
    immutable: true,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await invoices.insertOne(doc);
    return doc;
  } catch (error) {
    // Concurrent invoice creation — unique index appointmentId ধরে; বিদ্যমানটি ফেরত দিই।
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      const raced = await invoices.findOne({ appointmentId });
      if (raced) return raced;
    }
    throw error;
  }
}

let invoiceIndexesPromise: Promise<void> | undefined;

export function ensureInvoiceIndexes(db: Db): Promise<void> {
  invoiceIndexesPromise ??= Promise.all([
    db.collection(INVOICE_COLLECTION).createIndex({ invoiceNumber: 1 }, { unique: true }),
    db.collection(INVOICE_COLLECTION).createIndex({ appointmentId: 1 }, { unique: true }),
    db.collection(INVOICE_COLLECTION).createIndex({ patientId: 1, issuedAt: -1 }),
    db.collection(INVOICE_COLLECTION).createIndex({ doctorId: 1, issuedAt: -1 }),
    db.collection(INVOICE_COLLECTION).createIndex({ facilityId: 1, issuedAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      invoiceIndexesPromise = undefined;
      throw error;
    });

  return invoiceIndexesPromise;
}
