import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import { canDownloadReceipt, createReceiptPdf } from "../src/lib/receipts.js";
import {
  generateTranId,
  initPaymentSchema,
  isGatewayFailureConfirmed,
  isHighRiskValidation,
  isSslCommerzValidationMatch,
  paymentListQuerySchema,
} from "../src/lib/payments.js";

test("receipt PDF embeds Bengali text and only accepts the owning patient", async () => {
  const patientId = new ObjectId();
  const pdf = await createReceiptPdf({
    bookingReference: "PRC-AB12CD34",
    consultationAt: "21 Dec 2026, 6:00 pm",
    doctorName: "ডা. Demo Doctor",
    amount: "1200.00",
    currency: "BDT",
    transactionId: "PRC-TXN-DEMO",
    paidAt: "21 Dec 2026, 5:55 pm",
  });

  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.ok(pdf.length > 1_000);
  assert.equal(canDownloadReceipt(String(patientId), patientId), true);
  assert.equal(canDownloadReceipt(String(new ObjectId()), patientId), false);
  assert.equal(canDownloadReceipt("invalid-id", patientId), false);
});

test("payment schemas and SSLCommerz validation matching", () => {
  assert.equal(initPaymentSchema.safeParse({ appointmentId: "507f1f77bcf86cd799439011" }).success, true);
  assert.equal(initPaymentSchema.safeParse({ appointmentId: "507f1f77bcf86cd799439011", amount: 1 }).success, false);
  assert.equal(initPaymentSchema.safeParse({ appointmentId: "bad-id" }).success, false);
  assert.equal(paymentListQuerySchema.safeParse({ page: "1", limit: "10" }).success, true);

  const tranId = generateTranId();
  assert.match(tranId, /^PRC-TXN-/);

  const expected = { tranId, amount: 1200, currency: "BDT" };
  assert.equal(
    isSslCommerzValidationMatch({ status: "VALID", tran_id: tranId, amount: "1200.00", currency: "BDT" }, expected),
    true,
  );
  assert.equal(
    isSslCommerzValidationMatch({ status: "VALIDATED", tran_id: tranId, amount: 1200, currency: "BDT" }, expected),
    true,
  );
  assert.equal(
    isSslCommerzValidationMatch({ status: "VALID", tran_id: tranId, amount: "1100.00", currency: "BDT" }, expected),
    false,
  );
  assert.equal(
    isSslCommerzValidationMatch({ status: "VALID", tran_id: tranId, amount: "1200.00", currency: "USD" }, expected),
    false,
  );
  assert.equal(
    isSslCommerzValidationMatch({ status: "VALID", tran_id: "OTHER", amount: "1200.00", currency: "BDT" }, expected),
    false,
  );
  assert.equal(
    isSslCommerzValidationMatch({ status: "FAILED", tran_id: tranId, amount: "1200.00", currency: "BDT" }, expected),
    false,
  );
  assert.equal(isHighRiskValidation({ risk_level: "0" }), false);
  assert.equal(isHighRiskValidation({ risk_level: "1" }), true);
  assert.equal(isHighRiskValidation({ risk_level: 1 }), true);

  assert.equal(
    isGatewayFailureConfirmed(
      { APIConnect: "DONE", element: [{ tran_id: tranId, status: "FAILED" }] },
      tranId,
      "failed",
    ),
    true,
  );
  assert.equal(
    isGatewayFailureConfirmed(
      { APIConnect: "DONE", element: [{ tran_id: tranId, status: "PENDING" }] },
      tranId,
      "failed",
    ),
    false,
  );
  assert.equal(
    isGatewayFailureConfirmed(
      { APIConnect: "DONE", element: [{ tran_id: tranId, status: "VALID" }] },
      tranId,
      "cancelled",
    ),
    false,
  );
});

test("protected payment endpoints require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/payments/init", "POST"],
    ["/api/payments/me", "GET"],
    ["/api/payments/status/PRC-TXN-123", "GET"],
    ["/api/payments/appointments/507f1f77bcf86cd799439011/receipt", "GET"],
    ["/api/payments/admin/reconciliation", "GET"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }

  for (const path of ["/api/payments/success", "/api/payments/ipn", "/api/payments/fail", "/api/payments/cancel"]) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 400);
    assert.notEqual(response.headers.get("cache-control"), "private, no-store");
  }
});
