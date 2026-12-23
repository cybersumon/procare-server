import crypto from "node:crypto";
import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

export const PAYMENT_COLLECTION = "payments";
export const PAYMENT_CURRENCY = "BDT";

export type PaymentStatus =
  | "initiated"
  | "paid"
  | "failed"
  | "cancelled"
  | "expired"
  | "review";

export const initPaymentSchema = z
  .object({
    appointmentId: z.string().trim().refine(ObjectId.isValid, "Invalid appointmentId."),
  })
  .strict();

export const paymentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const adminTransactionFields = [
  "bookingReference",
  "tranId",
  "amount",
  "currency",
  "paymentStatus",
  "gatewayStatus",
  "reconciliationRequired",
  "reconciliationNote",
  "validatedAt",
  "createdAt",
  "updatedAt",
] as const;

export function serializeAdminTransaction(doc: Record<string, unknown>) {
  const result: Record<string, unknown> = {
    id: String(doc._id),
    ...(doc.appointmentId !== undefined ? { appointmentId: String(doc.appointmentId) } : {}),
    ...(doc.patientId !== undefined ? { patientId: String(doc.patientId) } : {}),
    ...(doc.doctorId !== undefined ? { doctorId: String(doc.doctorId) } : {}),
    ...(doc.facilityId !== undefined && doc.facilityId !== null
      ? { facilityId: String(doc.facilityId) }
      : {}),
  };
  for (const field of adminTransactionFields) {
    if (Object.prototype.hasOwnProperty.call(doc, field)) result[field] = doc[field];
  }
  return result;
}

export function generateTranId(): string {
  return `PRC-TXN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

export interface SslCommerzValidationPayload {
  status?: unknown;
  tran_id?: unknown;
  val_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  risk_level?: unknown;
  risk_title?: unknown;
}

export function isHighRiskValidation(payload: SslCommerzValidationPayload): boolean {
  return payload.risk_level === 1 || payload.risk_level === "1";
}

// SSLCommerz validation response-এর status, tran_id, amount এবং currency যাচাই করি।
export function isSslCommerzValidationMatch(
  payload: SslCommerzValidationPayload,
  expected: { tranId: string; amount: number; currency: string },
): boolean {
  const status = typeof payload.status === "string" ? payload.status.toUpperCase() : "";
  if (status !== "VALID" && status !== "VALIDATED") return false;
  if (payload.tran_id !== expected.tranId) return false;
  if (payload.currency !== expected.currency) return false;
  const numericAmount = Number(payload.amount);
  if (!Number.isFinite(numericAmount) || Math.abs(numericAmount - expected.amount) >= 0.01) {
    return false;
  }
  return true;
}

export async function initiateSslCommerzSession(params: {
  baseUrl: string;
  storeId: string;
  storePasswd: string;
  amount: number;
  currency: string;
  tranId: string;
  apiPublicUrl: string;
  customerName: string;
  customerEmail: string;
}): Promise<{ ok: boolean; gatewayUrl?: string; reason?: string }> {
  const form = new URLSearchParams({
    store_id: params.storeId,
    store_passwd: params.storePasswd,
    total_amount: params.amount.toFixed(2),
    currency: params.currency,
    tran_id: params.tranId,
    success_url: `${params.apiPublicUrl}/api/payments/success`,
    fail_url: `${params.apiPublicUrl}/api/payments/fail`,
    cancel_url: `${params.apiPublicUrl}/api/payments/cancel`,
    ipn_url: `${params.apiPublicUrl}/api/payments/ipn`,
    cus_name: params.customerName,
    cus_email: params.customerEmail,
    cus_add1: "Dhaka",
    cus_city: "Dhaka",
    cus_country: "Bangladesh",
    cus_phone: "01700000000",
    product_name: "ProCare Consultation",
    product_category: "Healthcare",
    product_profile: "general",
    shipping_method: "NO",
    num_of_item: "1",
  });

  const response = await fetch(`${params.baseUrl}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  if (!response.ok) {
    return { ok: false, reason: `HTTP_${response.status}` };
  }

  const data = (await response.json()) as Record<string, unknown>;
  if (data.status === "SUCCESS" && typeof data.GatewayPageURL === "string" && data.GatewayPageURL) {
    return { ok: true, gatewayUrl: data.GatewayPageURL };
  }

  return {
    ok: false,
    reason: typeof data.failedreason === "string" ? data.failedreason : "GATEWAY_INIT_FAILED",
  };
}

export async function validateSslCommerzTransaction(params: {
  baseUrl: string;
  storeId: string;
  storePasswd: string;
  valId: string;
}): Promise<SslCommerzValidationPayload | null> {
  const url = new URL("/validator/api/validationserverAPI.php", params.baseUrl);
  url.searchParams.set("val_id", params.valId);
  url.searchParams.set("store_id", params.storeId);
  url.searchParams.set("store_passwd", params.storePasswd);
  url.searchParams.set("format", "json");

  const response = await fetch(url.toString(), { method: "GET" });
  if (!response.ok) return null;
  return (await response.json()) as SslCommerzValidationPayload;
}

export interface SslCommerzMerchantQueryResponse {
  APIConnect?: unknown;
  no_of_trans_found?: unknown;
  element?: Array<{
    status?: unknown;
    tran_id?: unknown;
  }>;
}

// Forged fail/cancel callback ঠেকাতে gateway থেকে লেনদেনটির প্রকৃত FAILED/CANCELLED প্রমাণ যাচাই করি।
export function isGatewayFailureConfirmed(
  payload: SslCommerzMerchantQueryResponse | null | undefined,
  tranId: string,
  expectedKind: "failed" | "cancelled",
): boolean {
  if (!payload || payload.APIConnect !== "DONE" || !Array.isArray(payload.element)) {
    return false;
  }
  const expectedStatuses = expectedKind === "failed" ? ["FAILED"] : ["CANCELLED"];
  return payload.element.some((item) => {
    const status = typeof item?.status === "string" ? item.status.toUpperCase() : "";
    return item?.tran_id === tranId && expectedStatuses.includes(status);
  });
}

export async function verifySslCommerzFailureOrCancel(params: {
  baseUrl: string;
  storeId: string;
  storePasswd: string;
  tranId: string;
  expectedKind: "failed" | "cancelled";
}): Promise<boolean> {
  const url = new URL("/validator/api/merchantTransIDvalidationAPI.php", params.baseUrl);
  url.searchParams.set("tran_id", params.tranId);
  url.searchParams.set("store_id", params.storeId);
  url.searchParams.set("store_passwd", params.storePasswd);
  url.searchParams.set("format", "json");

  const response = await fetch(url.toString(), { method: "GET" });
  if (!response.ok) return false;
  const payload = (await response.json()) as SslCommerzMerchantQueryResponse;
  return isGatewayFailureConfirmed(payload, params.tranId, params.expectedKind);
}

let paymentIndexesPromise: Promise<void> | undefined;

export function ensurePaymentIndexes(db: Db): Promise<void> {
  paymentIndexesPromise ??= Promise.all([
    db.collection(PAYMENT_COLLECTION).createIndex({ tranId: 1 }, { unique: true }),
    db.collection(PAYMENT_COLLECTION).createIndex(
      { appointmentId: 1 },
      { unique: true, partialFilterExpression: { paymentStatus: { $in: ["initiated", "paid"] } } },
    ),
    db.collection(PAYMENT_COLLECTION).createIndex({ appointmentId: 1, _id: -1 }),
    db.collection(PAYMENT_COLLECTION).createIndex({ patientId: 1, _id: -1 }),
    db.collection(PAYMENT_COLLECTION).createIndex({ paymentStatus: 1, reconciliationRequired: 1, _id: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      paymentIndexesPromise = undefined;
      throw error;
    });

  return paymentIndexesPromise;
}
