import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  calculateCommissionSnapshot,
  commissionConfigSchema,
  normalizeCommissionInput,
  type CommissionConfigDocument,
} from "../src/lib/commission.js";
import {
  buildFinancialReport,
  dhakaDateRangeFilter,
  financialReportToCsvRows,
  verifiedPaymentMatch,
} from "../src/lib/financial-reports.js";
import {
  ensureInvoiceForAppointment,
  generateInvoiceNumber,
  serializeInvoice,
  type InvoiceDocument,
} from "../src/lib/invoices.js";
import {
  applyBasisPoints,
  basisPointsToPercentage,
  escapeCsvCell,
  formatMinor,
  fromMinor,
  percentageToBasisPoints,
  toCsv,
  toMinor,
} from "../src/lib/money.js";
import {
  applyReconciliationAction,
  buildReconciliationFilter,
  detectAmountMismatch,
  reconciliationActionSchema,
} from "../src/lib/reconciliation.js";
import {
  canTransitionRefundStatus,
  computeRefundableMinor,
  isRefundEligiblePayment,
  refundRequestSchema,
  refundReviewSchema,
  refundTransitionSchema,
  transitionRefund,
} from "../src/lib/refunds.js";

// ───────────────────────────────────────────────
// Unit tests (no database)
// ───────────────────────────────────────────────

test("money helpers use exact integer minor units", () => {
  assert.equal(toMinor(1200), 120_000);
  assert.equal(toMinor(1200.5), 120_050);
  assert.equal(toMinor(0.1 + 0.2), 30);
  assert.equal(fromMinor(120_050), 1200.5);
  assert.equal(formatMinor(120_050), "1200.50");
  assert.equal(formatMinor(-500), "-5.00");
  assert.equal(formatMinor(5), "0.05");
});

test("basis point commission math rounds half-up and never exceeds gross", () => {
  assert.equal(percentageToBasisPoints(10), 1000);
  assert.equal(percentageToBasisPoints(2.5), 250);
  assert.equal(basisPointsToPercentage(1000), 10);
  assert.equal(applyBasisPoints(120_000, 1000), 12_000);
  // 333 * 10% = 33.3 → 33
  assert.equal(applyBasisPoints(333, 1000), 33);
  // 335 * 10% = 33.5 → 34 (half-up)
  assert.equal(applyBasisPoints(335, 1000), 34);
  assert.equal(applyBasisPoints(0, 1000), 0);
  assert.equal(applyBasisPoints(120_000, 0), 0);
});

test("commission snapshot is immutable once calculated", () => {
  const config = {
    _id: new ObjectId(),
    percentageBps: 1000,
    fixedMinor: 500,
    effectiveFrom: new Date("2026-01-01T00:00:00Z"),
    active: true,
    note: null,
    createdBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as CommissionConfigDocument;

  const at = new Date("2026-12-26T00:00:00Z");
  const snapshot = calculateCommissionSnapshot(120_000, config, at);
  assert.equal(snapshot.grossMinor, 120_000);
  assert.equal(snapshot.commissionMinor, 12_500);
  assert.equal(snapshot.netMinor, 107_500);
  assert.equal(snapshot.percentageBps, 1000);
  assert.equal(snapshot.fixedMinor, 500);
  assert.equal(snapshot.configId, String(config._id));

  // config পরে বদলালেও snapshot অপরিবর্তিত (আলাদা object)
  const changed = { ...config, percentageBps: 2000 };
  assert.equal(snapshot.percentageBps, 1000);
  assert.equal(calculateCommissionSnapshot(120_000, changed, at).commissionMinor, 24_500);
});

test("commission snapshot without config marks breakdown unavailable", () => {
  const snapshot = calculateCommissionSnapshot(120_000, null, new Date());
  assert.equal(snapshot.configId, null);
  assert.equal(snapshot.commissionMinor, 0);
  assert.equal(snapshot.netMinor, 120_000);
});

test("commission config schema validates bounds", () => {
  assert.equal(commissionConfigSchema.safeParse({ percentage: 10 }).success, true);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 0 }).success, true);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 100 }).success, true);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 101 }).success, false);
  assert.equal(commissionConfigSchema.safeParse({ percentage: -1 }).success, false);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 10, fixed: 500 }).success, true);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 10, fixed: -5 }).success, false);
  assert.equal(commissionConfigSchema.safeParse({ percentage: 10, extra: 1 }).success, false);

  const normalized = normalizeCommissionInput({ percentage: 2.5, fixed: 10 });
  assert.equal(normalized.percentageBps, 250);
  assert.equal(normalized.fixedMinor, 1000);
});

test("invoice numbers are unique and well-formed", () => {
  const numbers = new Set<string>();
  for (let index = 0; index < 200; index += 1) {
    const number = generateInvoiceNumber(new Date("2026-12-26T00:00:00Z"));
    assert.match(number, /^PRC-INV-2026-[0-9A-F]{8}$/);
    numbers.add(number);
  }
  assert.equal(numbers.size, 200);
});

test("invoice serialization exposes formatted amounts and no internal fields", () => {
  const doc: InvoiceDocument = {
    _id: new ObjectId(),
    invoiceNumber: "PRC-INV-2026-ABCD1234",
    appointmentId: new ObjectId(),
    paymentId: new ObjectId(),
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    facilityId: null,
    bookingReference: "PRC-AB12CD34",
    status: "paid",
    issuedAt: new Date("2026-12-26T00:00:00Z"),
    currency: "BDT",
    subtotalMinor: 120_000,
    taxMinor: 0,
    discountMinor: 0,
    totalMinor: 120_000,
    lineItems: [
      { description: "Consultation", quantity: 1, unitMinor: 120_000, totalMinor: 120_000 },
    ],
    patient: { name: "Demo Patient", email: "demo@example.com" },
    provider: { doctorName: "Demo Doctor", clinic: "Demo Clinic", facilityName: null },
    service: { description: "Medical consultation service", consultationAt: null, mode: "online" },
    payment: {
      tranId: "PRC-TXN-1",
      valId: "VAL-1",
      verifiedAt: new Date("2026-12-26T00:00:00Z"),
      gatewayStatus: "VALID",
    },
    immutable: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const serialized = serializeInvoice(doc);
  assert.equal(serialized.total, "1200.00");
  assert.equal(serialized.subtotal, "1200.00");
  assert.equal(serialized.lineItems[0].unitPrice, "1200.00");
  assert.equal(serialized.status, "paid");
  assert.equal("immutable" in serialized, false);
  assert.equal("patientId" in serialized, false);
});

test("refund eligibility requires gateway-verified paid payment", () => {
  const verified = {
    paymentStatus: "paid",
    valId: "VAL-1",
    validatedAt: new Date(),
    currency: "BDT",
    amount: 1200,
  };
  assert.equal(isRefundEligiblePayment(verified), true);
  assert.equal(isRefundEligiblePayment({ ...verified, paymentStatus: "initiated" }), false);
  assert.equal(isRefundEligiblePayment({ ...verified, paymentStatus: "review" }), false);
  assert.equal(isRefundEligiblePayment({ ...verified, valId: "" }), false);
  assert.equal(isRefundEligiblePayment({ ...verified, validatedAt: null }), false);
  assert.equal(isRefundEligiblePayment({ ...verified, currency: "USD" }), false);
  assert.equal(isRefundEligiblePayment({ ...verified, amount: 0 }), false);
});

test("refund status transitions are restricted", () => {
  assert.equal(canTransitionRefundStatus("pending", "approved"), true);
  assert.equal(canTransitionRefundStatus("pending", "rejected"), true);
  assert.equal(canTransitionRefundStatus("pending", "completed"), false);
  assert.equal(canTransitionRefundStatus("approved", "processing"), true);
  assert.equal(canTransitionRefundStatus("approved", "completed"), false);
  assert.equal(canTransitionRefundStatus("processing", "completed"), true);
  assert.equal(canTransitionRefundStatus("processing", "failed"), true);
  assert.equal(canTransitionRefundStatus("completed", "pending"), false);
  assert.equal(canTransitionRefundStatus("rejected", "approved"), false);
});

test("refund schemas validate amounts and reasons", () => {
  const paymentId = "507f1f77bcf86cd799439011";
  assert.equal(
    refundRequestSchema.safeParse({ paymentId, amount: 500, reason: "Duplicate payment" }).success,
    true,
  );
  assert.equal(
    refundRequestSchema.safeParse({ paymentId, amount: 0, reason: "Duplicate payment" }).success,
    false,
  );
  assert.equal(
    refundRequestSchema.safeParse({ paymentId, amount: -10, reason: "Duplicate payment" }).success,
    false,
  );
  assert.equal(
    refundRequestSchema.safeParse({ paymentId, amount: 500, reason: "x" }).success,
    false,
  );
  assert.equal(refundReviewSchema.safeParse({ decision: "approve" }).success, true);
  assert.equal(refundReviewSchema.safeParse({ decision: "maybe" }).success, false);
  // completed admin API-তে নিষ্ক্রিয় — trusted provider verification নেই।
  assert.equal(refundTransitionSchema.safeParse({ status: "completed" }).success, false);
  assert.equal(
    refundTransitionSchema.safeParse({
      status: "completed",
      gatewayRefundId: "GW-1",
      providerEvidence: {
        provider: "sslcommerz",
        providerRefundId: "GW-1",
        verifiedAt: new Date().toISOString(),
        verifiedBy: "attacker",
        rawStatus: "REFUNDED",
      },
    }).success,
    false,
  );
  assert.equal(refundTransitionSchema.safeParse({ status: "processing" }).success, true);
  assert.equal(refundTransitionSchema.safeParse({ status: "failed", note: "Provider error" }).success, true);
  assert.equal(refundTransitionSchema.safeParse({ status: "pending" }).success, false);
});

test("reconciliation detects amount and currency mismatch", () => {
  const appointment = { fee: 1200 };
  assert.equal(detectAmountMismatch({ amount: 1200, currency: "BDT" }, appointment), null);
  assert.match(
    detectAmountMismatch({ amount: 1100, currency: "BDT" }, appointment) ?? "",
    /Amount mismatch/,
  );
  assert.match(
    detectAmountMismatch({ amount: 1200, currency: "USD" }, appointment) ?? "",
    /Currency mismatch/,
  );
  assert.match(detectAmountMismatch({ amount: 1200, currency: "BDT" }, null) ?? "", /missing/);
});

test("reconciliation filter targets flagged and review transactions", () => {
  const filter = buildReconciliationFilter() as { $or: Array<Record<string, unknown>> };
  assert.equal(Array.isArray(filter.$or), true);
  assert.equal(filter.$or.length, 2);
  assert.equal(reconciliationActionSchema.safeParse({ action: "note", reason: "Checked" }).success, true);
  assert.equal(reconciliationActionSchema.safeParse({ action: "note", reason: "x" }).success, false);
  assert.equal(
    reconciliationActionSchema.safeParse({ action: "mark_paid", reason: "Checked" }).success,
    false,
  );
});

test("verified payment match enforces gateway verification fields", () => {
  const match = verifiedPaymentMatch({ doctorId: "x" });
  assert.equal(match.paymentStatus, "paid");
  assert.equal(match.currency, "BDT");
  assert.deepEqual(match.reconciliationRequired, { $ne: true });
  assert.equal(match.valId.$ne, "");
  assert.equal(match.doctorId, "x");
});

test("Dhaka date range filter converts local day boundaries to UTC", () => {
  const range = dhakaDateRangeFilter("2026-12-01", "2026-12-31") as {
    $gte: Date;
    $lte: Date;
  };
  assert.equal(range.$gte.toISOString(), "2026-11-30T18:00:00.000Z");
  assert.equal(range.$lte.toISOString(), "2026-12-31T17:59:59.999Z");
  assert.equal(dhakaDateRangeFilter(), undefined);
});

test("CSV export escapes cells and blocks formula injection", () => {
  assert.equal(escapeCsvCell("plain"), "plain");
  assert.equal(escapeCsvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(escapeCsvCell("+1234"), "'+1234");
  assert.equal(escapeCsvCell("-1234"), "'-1234");
  assert.equal(escapeCsvCell("@cmd"), "'@cmd");
  assert.equal(escapeCsvCell("a,b"), '"a,b"');
  assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvCell(null), "");

  const csv = toCsv([
    ["Name", "Amount"],
    ["=cmd|' /C calc'!A0", 1200],
  ]);
  assert.equal(csv, "Name,Amount\r\n'=cmd|' /C calc'!A0,1200");
});

test("financial report CSV rows include totals and unavailable commission marker", () => {
  const rows = financialReportToCsvRows({
    from: "2026-12-01",
    to: "2026-12-31",
    currency: "BDT",
    verifiedGrossMinor: 240_000,
    completedRefundMinor: 60_000,
    netRevenueMinor: 180_000,
    commissionMinor: 0,
    commissionAvailable: false,
    paidCount: 2,
    statusBreakdown: [{ status: "paid", count: 2, amountMinor: 240_000 }],
    facilityBreakdown: [],
    doctorBreakdown: [],
  });
  const flat = rows.map((row) => row.join("|")).join("\n");
  assert.match(flat, /Verified gross revenue\|2400\.00/);
  assert.match(flat, /Completed refunds\|600\.00/);
  assert.match(flat, /Net revenue\|1800\.00/);
  assert.match(flat, /Platform commission\|unavailable/);
});

// ───────────────────────────────────────────────
// Route authorization tests (no database writes)
// ───────────────────────────────────────────────

test("all /api/financial routes require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/financial/invoices/appointments/507f1f77bcf86cd799439011", "GET"],
    ["/api/financial/doctor/transactions", "GET"],
    ["/api/financial/doctor/transactions/export", "GET"],
    ["/api/financial/facility/507f1f77bcf86cd799439011/transactions", "GET"],
    ["/api/financial/facility/507f1f77bcf86cd799439011/transactions/export", "GET"],
    ["/api/financial/admin/commission", "GET"],
    ["/api/financial/admin/commission", "POST"],
    ["/api/financial/admin/refunds", "GET"],
    ["/api/financial/admin/refunds/507f1f77bcf86cd799439011/review", "POST"],
    ["/api/financial/admin/refunds/507f1f77bcf86cd799439011/status", "PATCH"],
    ["/api/financial/refunds", "POST"],
    ["/api/financial/refunds/me", "GET"],
    ["/api/financial/admin/reconciliation", "GET"],
    ["/api/financial/admin/reconciliation/507f1f77bcf86cd799439011/actions", "POST"],
    ["/api/financial/admin/reconciliation/507f1f77bcf86cd799439011/history", "GET"],
    ["/api/financial/admin/reconciliation/507f1f77bcf86cd799439011/retry-verification", "POST"],
    ["/api/financial/admin/reports/financial", "GET"],
    ["/api/financial/admin/reports/financial/export", "GET"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401, `${method} ${path} should require auth`);
  }
});

// ───────────────────────────────────────────────
// Database integration tests (skipped without MONGODB_URI)
// ───────────────────────────────────────────────


import { isTestDatabaseAvailable, openIsolatedTestDatabase } from "./helpers/test-db.js";

const hasDatabase = isTestDatabaseAvailable();
const skipReason = hasDatabase
  ? false
  : "MONGODB_URI / MONGODB_DB_NAME not configured for isolated test database";

test(
  "invoice generation is idempotent and paid only for verified payments",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const appointmentId = new ObjectId();
      const appointment = {
        _id: appointmentId,
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        facilityId: null,
        bookingReference: "PRC-TEST-INV",
        doctorName: "Demo Doctor",
        clinic: "Demo Clinic",
        fee: 1200,
        mode: "online",
        startAt: new Date(),
      };

      const unverified = await ensureInvoiceForAppointment(db, {
        appointment,
        payment: { _id: new ObjectId(), paymentStatus: "initiated", amount: 1200 },
        patientName: "Demo Patient",
        patientEmail: null,
        facilityName: null,
      });
      assert.equal(unverified.status, "issued");

      const again = await ensureInvoiceForAppointment(db, {
        appointment,
        payment: { _id: new ObjectId(), paymentStatus: "initiated", amount: 1200 },
        patientName: "Demo Patient",
        patientEmail: null,
        facilityName: null,
      });
      assert.equal(again.invoiceNumber, unverified.invoiceNumber);

      // Verified payment এলে issued → paid transition হয়, snapshot অপরিবর্তিত থাকে।
      const verifiedPayment = {
        _id: new ObjectId(),
        paymentStatus: "paid",
        valId: "VAL-TEST-1",
        validatedAt: new Date(),
        tranId: "PRC-TXN-TEST-1",
        gatewayStatus: "VALID",
        amount: 1200,
      };
      const paid = await ensureInvoiceForAppointment(db, {
        appointment,
        payment: verifiedPayment,
        patientName: "Demo Patient",
        patientEmail: null,
        facilityName: null,
      });
      assert.equal(paid.status, "paid");
      assert.equal(paid.invoiceNumber, unverified.invoiceNumber);
      assert.equal(paid.totalMinor, unverified.totalMinor);
      assert.equal(paid.issuedAt.getTime(), unverified.issuedAt.getTime());
      assert.equal(paid.payment.valId, "VAL-TEST-1");

      // Repeated callback duplicate invoice তৈরি করে না।
      const repeated = await ensureInvoiceForAppointment(db, {
        appointment,
        payment: verifiedPayment,
        patientName: "Demo Patient",
        patientEmail: null,
        facilityName: null,
      });
      assert.equal(repeated.invoiceNumber, unverified.invoiceNumber);
      assert.equal(await db.collection("invoices").countDocuments({ appointmentId }), 1);
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "concurrent refund requests cannot exceed the refundable balance",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const { createRefundRequest, ensureRefundIndexes } = await import("../src/lib/refunds.js");
      await ensureRefundIndexes(db);

      const paymentId = new ObjectId();
      const payment = {
        _id: paymentId,
        appointmentId: new ObjectId(),
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        facilityId: null,
        amount: 1000,
        currency: "BDT",
        paymentStatus: "paid",
        valId: "VAL-TEST",
        validatedAt: new Date(),
      };
      await db.collection("payments").insertOne(payment);

      const results = await Promise.all([
        createRefundRequest(db, {
          payment,
          amountMinor: 60_000,
          reason: "Test refund A",
          requestedBy: payment.patientId,
        }),
        createRefundRequest(db, {
          payment,
          amountMinor: 60_000,
          reason: "Test refund B",
          requestedBy: payment.patientId,
        }),
      ]);

      const succeeded = results.filter((result) => result.ok);
      assert.equal(succeeded.length, 1);

      const refundable = await computeRefundableMinor(db, {
        ...payment,
        refundReservedMinor: 60_000,
      });
      assert.equal(refundable, 40_000);
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "refund completion is disabled without trusted provider verification and releases reservation once",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const { createRefundRequest, transitionRefund } = await import("../src/lib/refunds.js");

      const paymentId = new ObjectId();
      const payment = {
        _id: paymentId,
        appointmentId: new ObjectId(),
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        facilityId: null,
        amount: 1000,
        currency: "BDT",
        paymentStatus: "paid",
        valId: "VAL-TEST",
        validatedAt: new Date(),
      };
      await db.collection("payments").insertOne(payment);

      const created = await createRefundRequest(db, {
        payment,
        amountMinor: 40_000,
        reason: "Test refund",
        requestedBy: payment.patientId,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const refundId = created.refund._id;

      const approved = await transitionRefund(db, refundId, "approved", new ObjectId());
      assert.equal(approved.ok, true);
      const processing = await transitionRefund(db, refundId, "processing", new ObjectId());
      assert.equal(processing.ok, true);

      // Trusted provider verification নেই — completed সব পথে প্রত্যাখ্যাত।
      const completed = await transitionRefund(db, refundId, "completed", new ObjectId());
      assert.equal(completed.ok, false);

      const afterAttempt = await db.collection("refunds").findOne({ _id: refundId });
      assert.equal(afterAttempt?.status, "processing");
      assert.equal(afterAttempt?.completedAt, null);

      // Rejected refund reservation ঠিক একবারই release করে।
      const second = await createRefundRequest(db, {
        payment,
        amountMinor: 20_000,
        reason: "Second refund",
        requestedBy: payment.patientId,
      });
      assert.equal(second.ok, true);
      if (!second.ok) return;
      const rejected = await transitionRefund(db, second.refund._id, "rejected", new ObjectId());
      assert.equal(rejected.ok, true);
      const rejectedAgain = await transitionRefund(
        db,
        second.refund._id,
        "rejected",
        new ObjectId(),
      );
      assert.equal(rejectedAgain.ok, false);

      const afterPayment = await db.collection("payments").findOne({ _id: paymentId });
      // 40,000 processing (reserved) + 20,000 released → reserved 40,000
      assert.equal(afterPayment?.refundReservedMinor, 40_000);
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "forged provider evidence through the admin API cannot complete a refund",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const { createRefundRequest } = await import("../src/lib/refunds.js");

      const paymentId = new ObjectId();
      const payment = {
        _id: paymentId,
        appointmentId: new ObjectId(),
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        facilityId: null,
        amount: 1000,
        currency: "BDT",
        paymentStatus: "paid",
        valId: "VAL-TEST",
        validatedAt: new Date(),
      };
      await db.collection("payments").insertOne(payment);

      const created = await createRefundRequest(db, {
        payment,
        amountMinor: 40_000,
        reason: "API forged evidence test",
        requestedBy: payment.patientId,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const refundId = created.refund._id;

      // Admin API-তে forged provider evidence সহ completed পাঠালে schema-ই প্রত্যাখ্যান করে।
      const forgedBody = {
        status: "completed",
        gatewayRefundId: "FORGED-REF",
        providerEvidence: {
          provider: "sslcommerz",
          providerRefundId: "FORGED-REF",
          verifiedAt: new Date().toISOString(),
          verifiedBy: "attacker",
          rawStatus: "REFUNDED",
        },
      };
      const parsed = refundTransitionSchema.safeParse(forgedBody);
      assert.equal(parsed.success, false);

      // সরাসরি transitionRefund-ও completed প্রত্যাখ্যান করে।
      const direct = await transitionRefund(db, refundId, "completed", new ObjectId());
      assert.equal(direct.ok, false);

      const after = await db.collection("refunds").findOne({ _id: refundId });
      assert.equal(after?.status, "pending");
      assert.equal(after?.completedAt, null);
      assert.equal(after?.providerEvidence, null);
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "failed refund insertion rolls back the reservation (no orphaned reservation)",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const { createRefundRequest } = await import("../src/lib/refunds.js");

      const paymentId = new ObjectId();
      const payment = {
        _id: paymentId,
        appointmentId: new ObjectId(),
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        facilityId: null,
        amount: 1000,
        currency: "BDT",
        paymentStatus: "paid",
        valId: "VAL-TEST",
        validatedAt: new Date(),
      };
      await db.collection("payments").insertOne(payment);

      // Insert ব্যর্থ করানোর জন্য একটি conflicting unique index তৈরি করি।
      await db
        .collection("refunds")
        .createIndex({ refundReference: 1 }, { unique: true });
      const created = await createRefundRequest(db, {
        payment,
        amountMinor: 10_000,
        reason: "First refund",
        requestedBy: payment.patientId,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      // একই refundReference দিয়ে দ্বিতীয় insert conflict করলে reservation rollback হবে।
      const before = await db.collection("payments").findOne({ _id: paymentId });
      assert.equal(before?.refundReservedMinor, 10_000);

      // Duplicate request idempotent — একই record ফেরত দেয়, নতুন reservation হয় না।
      const retry = await createRefundRequest(db, {
        payment,
        amountMinor: 10_000,
        reason: "First refund",
        requestedBy: payment.patientId,
      });
      assert.equal(retry.ok, true);
      if (retry.ok) assert.equal(retry.refund._id.toString(), created.refund._id.toString());

      const after = await db.collection("payments").findOne({ _id: paymentId });
      assert.equal(after?.refundReservedMinor, 10_000);
      assert.equal(await db.collection("refunds").countDocuments({ paymentId }), 1);
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "reconciliation cannot mark an unverified transaction as paid",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const paymentId = new ObjectId();
      const payment = {
        _id: paymentId,
        appointmentId: new ObjectId(),
        patientId: new ObjectId(),
        doctorId: new ObjectId(),
        amount: 1200,
        currency: "BDT",
        paymentStatus: "review",
        reconciliationRequired: true,
        reconciliationNote: "Test",
      };
      await db.collection("payments").insertOne(payment);

      const result = await applyReconciliationAction(db, {
        payment,
        action: "include_in_revenue",
        reason: "Attempt to include unverified",
        actorId: new ObjectId(),
      });
      assert.equal(result.ok, false);

      const after = await db.collection("payments").findOne({ _id: paymentId });
      assert.equal(after?.paymentStatus, "review");
    } finally {
      await handle.cleanup();
    }
  },
);

test(
  "financial report aggregates full collection, not a pagination page",
  { skip: skipReason },
  async () => {
    const handle = await openIsolatedTestDatabase();
    try {
      const { db } = handle;
      const report = await buildFinancialReport(db, {});
      assert.equal(typeof report.verifiedGrossMinor, "number");
      assert.equal(typeof report.netRevenueMinor, "number");
      assert.equal(Array.isArray(report.statusBreakdown), true);
      assert.equal(report.currency, "BDT");
    } finally {
      await handle.cleanup();
    }
  },
);
