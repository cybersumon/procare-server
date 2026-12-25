import { Router, type RequestHandler } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import { getPaymentConfig } from "../config/env.js";
import { APPOINTMENT_COLLECTION, ensureAppointmentIndexes } from "../lib/appointments.js";
import {
  calculateCommissionSnapshot,
  commissionConfigSchema,
  ensureCommissionIndexes,
  normalizeCommissionInput,
  resolveCommissionConfig,
  serializeCommissionConfig,
  COMMISSION_CONFIG_COLLECTION,
  type CommissionConfigDocument,
} from "../lib/commission.js";
import {
  buildFinancialReport,
  financialReportToCsvRows,
  findAppointmentForPayment,
  listDoctorTransactions,
  listFacilityTransactions,
} from "../lib/financial-reports.js";
import {
  ensureInvoiceIndexes,
  ensureInvoiceForAppointment,
  INVOICE_COLLECTION,
  serializeInvoice,
  type InvoiceDocument,
} from "../lib/invoices.js";
import { toCsv, toMinor } from "../lib/money.js";
import {
  ensurePaymentIndexes,
  isSslCommerzValidationMatch,
  PAYMENT_COLLECTION,
  PAYMENT_CURRENCY,
  validateSslCommerzTransaction,
} from "../lib/payments.js";
import {
  applyReconciliationAction,
  buildReconciliationFilter,
  detectAmountMismatch,
  ensureReconciliationIndexes,
  findDuplicateTranIds,
  reconciliationActionSchema,
  serializeReconciliationAction,
  RECONCILIATION_COLLECTION,
  type ReconciliationActionDocument,
} from "../lib/reconciliation.js";
import {
  createRefundRequest,
  ensureRefundIndexes,
  isRefundEligiblePayment,
  refundRequestSchema,
  refundReviewSchema,
  refundTransitionSchema,
  serializeRefund,
  transitionRefund,
  REFUND_COLLECTION,
  type RefundDocument,
} from "../lib/refunds.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  checkFacilityScopedAccess,
  ensureMembershipIndexes,
} from "../lib/facility-memberships.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

const dateRangeQuerySchema = z.object({
  from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

function sendCsv(response: Parameters<RequestHandler>[1], filename: string, csv: string) {
  response
    .status(200)
    .set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    })
    .send(csv);
}

// ───────────────────────────────────────────────
// Invoice & receipt (patient-owned)
// ───────────────────────────────────────────────

router.get(
  "/invoices/appointments/:appointmentId",
  privateNoStore,
  requireAuth,
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const actorId = request.authUser?.id;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actorId ||
        !ObjectId.isValid(actorId)
      ) {
        response.status(400).json({ success: false, message: "Invalid invoice request." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([
        ensureInvoiceIndexes(db),
        ensurePaymentIndexes(db),
        ensureAppointmentIndexes(db),
      ]);

      const appointment = await db
        .collection(APPOINTMENT_COLLECTION)
        .findOne({ _id: new ObjectId(appointmentId) });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }

      const isOwner =
        appointment.patientId instanceof ObjectId &&
        appointment.patientId.equals(new ObjectId(actorId));
      const isAdmin = request.authUser?.role === "admin";
      if (!isOwner && !isAdmin) {
        response.status(403).json({ success: false, message: "Access denied." });
        return;
      }

      // একাধিক payment attempt থাকতে পারে — verified paid attempt-কেই প্রাধান্য দিই।
      const payment =
        (await db.collection(PAYMENT_COLLECTION).findOne({
          appointmentId: appointment._id,
          paymentStatus: "paid",
          valId: { $type: "string", $ne: "" },
          validatedAt: { $type: "date" },
        })) ??
        (await db
          .collection(PAYMENT_COLLECTION)
          .findOne({ appointmentId: appointment._id }, { sort: { _id: -1 } }));

      const patient = await db
        .collection("user")
        .findOne(
          { _id: appointment.patientId },
          { projection: { name: 1, email: 1 } },
        );

      let facilityName: string | null = null;
      if (appointment.facilityId instanceof ObjectId) {
        const facility = await db
          .collection("facilities")
          .findOne({ _id: appointment.facilityId }, { projection: { name: 1 } });
        facilityName = typeof facility?.name === "string" ? facility.name : null;
      }

      const invoice = await ensureInvoiceForAppointment(db, {
        appointment,
        payment,
        patientName: typeof patient?.name === "string" ? patient.name : "Patient",
        patientEmail: typeof patient?.email === "string" ? patient.email : null,
        facilityName,
      });

      response.json({ success: true, data: serializeInvoice(invoice) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Doctor financial management
// ───────────────────────────────────────────────

router.get(
  "/doctor/transactions",
  privateNoStore,
  requireAuth,
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      const userId = request.authUser?.id;
      if (!parsed.success || !userId || !ObjectId.isValid(userId)) {
        response.status(400).json({ success: false, message: "Invalid transaction query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([
        ensurePaymentIndexes(db),
        ensureRefundIndexes(db),
        ensureAppointmentIndexes(db),
      ]);

      const doctor = await db.collection(DOCTOR_COLLECTION).findOne(
        {
          userId: new ObjectId(userId),
          verificationStatus: "approved",
          verifiedBadge: true,
        },
        { projection: { _id: 1 } },
      );
      if (!doctor) {
        response.status(403).json({ success: false, message: "Verified active doctor profile required." });
        return;
      }

      const result = await listDoctorTransactions(db, doctor._id, {
        from: parsed.data.from,
        to: parsed.data.to,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      response.json({
        success: true,
        data: result.items,
        total: result.total,
        page: parsed.data.page,
        limit: parsed.data.limit,
        summary: {
          gross: result.grossMinor / 100,
          commission: result.commissionAvailable ? result.commissionMinor / 100 : null,
          commissionAvailable: result.commissionAvailable,
          refunds: result.refundMinor / 100,
          net: result.commissionAvailable ? result.netMinor / 100 : null,
          currency: PAYMENT_CURRENCY,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  "/doctor/transactions/export",
  privateNoStore,
  requireAuth,
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      const userId = request.authUser?.id;
      if (!parsed.success || !userId || !ObjectId.isValid(userId)) {
        response.status(400).json({ success: false, message: "Invalid export query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([ensurePaymentIndexes(db), ensureRefundIndexes(db)]);

      const doctor = await db.collection(DOCTOR_COLLECTION).findOne(
        { userId: new ObjectId(userId), verificationStatus: "approved", verifiedBadge: true },
        { projection: { _id: 1 } },
      );
      if (!doctor) {
        response.status(403).json({ success: false, message: "Verified active doctor profile required." });
        return;
      }

      const result = await listDoctorTransactions(db, doctor._id, {
        from: parsed.data.from,
        to: parsed.data.to,
        page: 1,
        limit: 10_000,
      });

      const rows: Array<Array<unknown>> = [
        ["Booking reference", "Transaction ID", "Amount", "Currency", "Status", "Verified at"],
        ...result.items.map((item) => [
          item.bookingReference ?? "",
          item.tranId ?? "",
          item.amount ?? 0,
          item.currency ?? PAYMENT_CURRENCY,
          item.paymentStatus ?? "",
          item.validatedAt instanceof Date ? item.validatedAt.toISOString() : "",
        ]),
      ];
      sendCsv(response, "ProCare-doctor-transactions.csv", toCsv(rows));
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Facility financial management (operator)
// ───────────────────────────────────────────────

router.get(
  "/facility/:facilityId/transactions",
  privateNoStore,
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const parsed = dateRangeQuerySchema
        .extend({ status: z.string().trim().max(30).optional() })
        .safeParse(request.query);
      const userId = request.authUser?.id;
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        !parsed.success ||
        !userId ||
        !ObjectId.isValid(userId)
      ) {
        response.status(400).json({ success: false, message: "Invalid transaction query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([
        ensureMembershipIndexes(db),
        ensurePaymentIndexes(db),
        ensureRefundIndexes(db),
      ]);

      const facilityId = new ObjectId(facilityIdParam);
      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userId),
        facilityId,
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const result = await listFacilityTransactions(db, facilityId, {
        from: parsed.data.from,
        to: parsed.data.to,
        status: parsed.data.status,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });

      response.json({
        success: true,
        data: result.items,
        total: result.total,
        page: parsed.data.page,
        limit: parsed.data.limit,
        summary: {
          gross: result.grossMinor / 100,
          refunds: result.refundMinor / 100,
          net: result.netMinor / 100,
          currency: PAYMENT_CURRENCY,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  "/facility/:facilityId/transactions/export",
  privateNoStore,
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      const userId = request.authUser?.id;
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        !parsed.success ||
        !userId ||
        !ObjectId.isValid(userId)
      ) {
        response.status(400).json({ success: false, message: "Invalid export query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([ensureMembershipIndexes(db), ensurePaymentIndexes(db)]);

      const facilityId = new ObjectId(facilityIdParam);
      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userId),
        facilityId,
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const result = await listFacilityTransactions(db, facilityId, {
        from: parsed.data.from,
        to: parsed.data.to,
        page: 1,
        limit: 10_000,
      });

      const rows: Array<Array<unknown>> = [
        ["Booking reference", "Transaction ID", "Amount", "Currency", "Status", "Verified at"],
        ...result.items.map((item) => [
          item.bookingReference ?? "",
          item.tranId ?? "",
          item.amount ?? 0,
          item.currency ?? PAYMENT_CURRENCY,
          item.paymentStatus ?? "",
          item.validatedAt instanceof Date ? item.validatedAt.toISOString() : "",
        ]),
      ];
      sendCsv(response, "ProCare-facility-transactions.csv", toCsv(rows));
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Admin: commission configuration
// ───────────────────────────────────────────────

router.get(
  "/admin/commission",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (_request, response, next) => {
    try {
      const { db } = await getMongoConnection();
      await ensureCommissionIndexes(db);
      const configs = await db
        .collection<CommissionConfigDocument>(COMMISSION_CONFIG_COLLECTION)
        .find({})
        .sort({ effectiveFrom: -1, _id: -1 })
        .limit(50)
        .toArray();
      response.json({ success: true, data: configs.map(serializeCommissionConfig) });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  "/admin/commission",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = commissionConfigSchema.safeParse(request.body);
      const actorId = request.authUser?.id;
      if (!parsed.success || !actorId || !ObjectId.isValid(actorId)) {
        response.status(400).json({
          success: false,
          message: parsed.success ? "Authentication required." : parsed.error.issues[0]?.message,
        });
        return;
      }

      const { db } = await getMongoConnection();
      await ensureCommissionIndexes(db);
      const now = new Date();
      const normalized = normalizeCommissionInput(parsed.data);

      // নতুন config active হলে আগের active config গুলো নিষ্ক্রিয় করি (history সংরক্ষিত থাকে)।
      await db
        .collection<CommissionConfigDocument>(COMMISSION_CONFIG_COLLECTION)
        .updateMany({ active: true }, { $set: { active: false, updatedAt: now } });

      const doc: CommissionConfigDocument = {
        _id: new ObjectId(),
        percentageBps: normalized.percentageBps,
        fixedMinor: normalized.fixedMinor,
        effectiveFrom: parsed.data.effectiveFrom ?? now,
        active: true,
        note: parsed.data.note ?? null,
        createdBy: new ObjectId(actorId),
        createdAt: now,
        updatedAt: now,
      };
      await db
        .collection<CommissionConfigDocument>(COMMISSION_CONFIG_COLLECTION)
        .insertOne(doc);

      response.status(201).json({ success: true, data: serializeCommissionConfig(doc) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Admin: refunds
// ───────────────────────────────────────────────

router.get(
  "/admin/refunds",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema
        .extend({ status: z.string().trim().max(30).optional() })
        .safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid refund query." });
        return;
      }

      const { db } = await getMongoConnection();
      await ensureRefundIndexes(db);
      const filter: Record<string, unknown> = {};
      if (parsed.data.status) filter.status = parsed.data.status;

      const refunds = db.collection<RefundDocument>(REFUND_COLLECTION);
      const [items, total] = await Promise.all([
        refunds
          .find(filter)
          .sort({ _id: -1 })
          .skip((parsed.data.page - 1) * parsed.data.limit)
          .limit(parsed.data.limit)
          .toArray(),
        refunds.countDocuments(filter),
      ]);

      response.json({
        success: true,
        data: items.map(serializeRefund),
        total,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  "/admin/refunds/:id/review",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const id = request.params.id;
      const parsed = refundReviewSchema.safeParse(request.body);
      const actorId = request.authUser?.id;
      if (
        typeof id !== "string" ||
        !ObjectId.isValid(id) ||
        !parsed.success ||
        !actorId ||
        !ObjectId.isValid(actorId)
      ) {
        response.status(400).json({ success: false, message: "Invalid refund review request." });
        return;
      }

      const { db } = await getMongoConnection();
      const nextStatus = parsed.data.decision === "approve" ? "approved" : "rejected";
      const result = await transitionRefund(
        db,
        new ObjectId(id),
        nextStatus,
        new ObjectId(actorId),
        { note: parsed.data.note },
      );
      if (!result.ok) {
        response.status(409).json({ success: false, message: result.reason });
        return;
      }
      response.json({ success: true, data: serializeRefund(result.refund) });
    } catch (error) {
      next(error);
    }
  },
);

router.patch(
  "/admin/refunds/:id/status",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const id = request.params.id;
      const parsed = refundTransitionSchema.safeParse(request.body);
      const actorId = request.authUser?.id;
      if (
        typeof id !== "string" ||
        !ObjectId.isValid(id) ||
        !parsed.success ||
        !actorId ||
        !ObjectId.isValid(actorId)
      ) {
        response.status(400).json({ success: false, message: "Invalid refund status request." });
        return;
      }

      const { db } = await getMongoConnection();
      const result = await transitionRefund(
        db,
        new ObjectId(id),
        parsed.data.status,
        new ObjectId(actorId),
        { note: parsed.data.note },
      );
      if (!result.ok) {
        response.status(409).json({ success: false, message: result.reason });
        return;
      }
      response.json({ success: true, data: serializeRefund(result.refund) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Patient: refund request & status
// ───────────────────────────────────────────────

router.post(
  "/refunds",
  privateNoStore,
  requireAuth,
  requireRole("user", "doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = refundRequestSchema.safeParse(request.body);
      const actorId = request.authUser?.id;
      if (!parsed.success || !actorId || !ObjectId.isValid(actorId)) {
        response.status(400).json({
          success: false,
          message: parsed.success ? "Authentication required." : parsed.error.issues[0]?.message,
        });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([ensurePaymentIndexes(db), ensureRefundIndexes(db)]);

      const payment = await db
        .collection(PAYMENT_COLLECTION)
        .findOne({ _id: new ObjectId(parsed.data.paymentId) });
      if (!payment) {
        response.status(404).json({ success: false, message: "Payment not found." });
        return;
      }
      if (!(payment.patientId instanceof ObjectId) || !payment.patientId.equals(new ObjectId(actorId))) {
        response.status(403).json({ success: false, message: "Access denied." });
        return;
      }
      if (!isRefundEligiblePayment(payment)) {
        response.status(409).json({
          success: false,
          message: "Only a gateway-verified paid transaction is eligible for a refund.",
        });
        return;
      }

      const amountMinor = toMinor(parsed.data.amount);
      if (amountMinor <= 0) {
        response.status(400).json({ success: false, message: "Refund amount must be positive." });
        return;
      }

      const result = await createRefundRequest(db, {
        payment,
        amountMinor,
        reason: parsed.data.reason,
        requestedBy: new ObjectId(actorId),
      });
      if (!result.ok) {
        response.status(409).json({ success: false, message: result.reason });
        return;
      }
      response.status(201).json({ success: true, data: serializeRefund(result.refund) });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  "/refunds/me",
  privateNoStore,
  requireAuth,
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      const actorId = request.authUser?.id;
      if (!parsed.success || !actorId || !ObjectId.isValid(actorId)) {
        response.status(400).json({ success: false, message: "Invalid refund query." });
        return;
      }

      const { db } = await getMongoConnection();
      await ensureRefundIndexes(db);
      const refunds = db.collection<RefundDocument>(REFUND_COLLECTION);
      const filter = { patientId: new ObjectId(actorId) };
      const [items, total] = await Promise.all([
        refunds
          .find(filter)
          .sort({ _id: -1 })
          .skip((parsed.data.page - 1) * parsed.data.limit)
          .limit(parsed.data.limit)
          .toArray(),
        refunds.countDocuments(filter),
      ]);

      response.json({
        success: true,
        data: items.map(serializeRefund),
        total,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Admin: reconciliation
// ───────────────────────────────────────────────

router.get(
  "/admin/reconciliation",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid reconciliation query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([
        ensurePaymentIndexes(db),
        ensureReconciliationIndexes(db),
        ensureAppointmentIndexes(db),
      ]);

      const payments = db.collection(PAYMENT_COLLECTION);
      const filter = buildReconciliationFilter();
      const [items, total] = await Promise.all([
        payments
          .find(filter)
          .sort({ _id: -1 })
          .skip((parsed.data.page - 1) * parsed.data.limit)
          .limit(parsed.data.limit)
          .toArray(),
        payments.countDocuments(filter),
      ]);

      const enriched = await Promise.all(
        items.map(async (payment) => {
          const appointment = await findAppointmentForPayment(db, payment.appointmentId);
          const mismatch = detectAmountMismatch(payment, appointment);
          const duplicates = await findDuplicateTranIds(
            db,
            String(payment.tranId ?? ""),
            payment._id as ObjectId,
          );
          return {
            id: String(payment._id),
            appointmentId: payment.appointmentId ? String(payment.appointmentId) : null,
            bookingReference: payment.bookingReference ?? null,
            tranId: payment.tranId ?? null,
            amount: payment.amount ?? 0,
            currency: payment.currency ?? PAYMENT_CURRENCY,
            paymentStatus: payment.paymentStatus ?? null,
            gatewayStatus: payment.gatewayStatus ?? null,
            reconciliationRequired: Boolean(payment.reconciliationRequired),
            reconciliationNote: payment.reconciliationNote ?? null,
            validatedAt: payment.validatedAt ?? null,
            mismatch,
            duplicateTranIds: duplicates.map(String),
          };
        }),
      );

      response.json({
        success: true,
        data: enriched,
        total,
        page: parsed.data.page,
        limit: parsed.data.limit,
      });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  "/admin/reconciliation/:paymentId/actions",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const paymentId = request.params.paymentId;
      const parsed = reconciliationActionSchema.safeParse(request.body);
      const actorId = request.authUser?.id;
      if (
        typeof paymentId !== "string" ||
        !ObjectId.isValid(paymentId) ||
        !parsed.success ||
        !actorId ||
        !ObjectId.isValid(actorId)
      ) {
        response.status(400).json({
          success: false,
          message: parsed.success ? "Invalid payment ID." : parsed.error.issues[0]?.message,
        });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([ensurePaymentIndexes(db), ensureReconciliationIndexes(db)]);

      const payment = await db
        .collection(PAYMENT_COLLECTION)
        .findOne({ _id: new ObjectId(paymentId) });
      if (!payment) {
        response.status(404).json({ success: false, message: "Transaction not found." });
        return;
      }

      const result = await applyReconciliationAction(db, {
        payment,
        action: parsed.data.action,
        reason: parsed.data.reason,
        actorId: new ObjectId(actorId),
      });
      if (!result.ok) {
        response.status(409).json({ success: false, message: result.reason });
        return;
      }
      response.status(201).json({ success: true, data: serializeReconciliationAction(result.action) });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  "/admin/reconciliation/:paymentId/history",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const paymentId = request.params.paymentId;
      if (typeof paymentId !== "string" || !ObjectId.isValid(paymentId)) {
        response.status(400).json({ success: false, message: "Invalid payment ID." });
        return;
      }

      const { db } = await getMongoConnection();
      await ensureReconciliationIndexes(db);
      const actions = await db
        .collection<ReconciliationActionDocument>(RECONCILIATION_COLLECTION)
        .find({ paymentId: new ObjectId(paymentId) })
        .sort({ createdAt: -1 })
        .toArray();

      response.json({ success: true, data: actions.map(serializeReconciliationAction) });
    } catch (error) {
      next(error);
    }
  },
);

// Safe retry of gateway verification — কখনোই verification ছাড়া paid করে না।
router.post(
  "/admin/reconciliation/:paymentId/retry-verification",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const paymentId = request.params.paymentId;
      if (typeof paymentId !== "string" || !ObjectId.isValid(paymentId)) {
        response.status(400).json({ success: false, message: "Invalid payment ID." });
        return;
      }

      const { db } = await getMongoConnection();
      await ensurePaymentIndexes(db);
      const payment = await db
        .collection(PAYMENT_COLLECTION)
        .findOne({ _id: new ObjectId(paymentId) });
      if (!payment) {
        response.status(404).json({ success: false, message: "Transaction not found." });
        return;
      }
      if (typeof payment.valId !== "string" || !payment.valId) {
        response.status(409).json({
          success: false,
          message: "No gateway validation reference is stored for this transaction.",
        });
        return;
      }

      const paymentConfig = getPaymentConfig();
      const validation = await validateSslCommerzTransaction({
        baseUrl: paymentConfig.SSLCOMMERZ_BASE_URL,
        storeId: paymentConfig.SSLCOMMERZ_STORE_ID,
        storePasswd: paymentConfig.SSLCOMMERZ_STORE_PASSWD,
        valId: payment.valId,
      });

      const matched =
        validation !== null &&
        isSslCommerzValidationMatch(validation, {
          tranId: String(payment.tranId),
          amount: Number(payment.amount),
          currency: String(payment.currency),
        });

      response.json({
        success: true,
        data: {
          verified: matched,
          gatewayStatus:
            typeof validation?.status === "string" ? validation.status : "UNAVAILABLE",
          paymentStatus: payment.paymentStatus,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Admin: financial report
// ───────────────────────────────────────────────

router.get(
  "/admin/reports/financial",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid report query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([
        ensurePaymentIndexes(db),
        ensureRefundIndexes(db),
        ensureAppointmentIndexes(db),
      ]);

      const report = await buildFinancialReport(db, {
        from: parsed.data.from,
        to: parsed.data.to,
      });

      response.json({
        success: true,
        data: {
          from: report.from,
          to: report.to,
          currency: report.currency,
          verifiedGross: report.verifiedGrossMinor / 100,
          completedRefunds: report.completedRefundMinor / 100,
          netRevenue: report.netRevenueMinor / 100,
          commission: report.commissionAvailable ? report.commissionMinor / 100 : null,
          commissionAvailable: report.commissionAvailable,
          paidCount: report.paidCount,
          statusBreakdown: report.statusBreakdown.map((row) => ({
            status: row.status,
            count: row.count,
            amount: row.amountMinor / 100,
          })),
          facilityBreakdown: report.facilityBreakdown.map((row) => ({
            facilityId: row.facilityId,
            gross: row.grossMinor / 100,
            refunds: row.refundMinor / 100,
            net: row.netMinor / 100,
            count: row.count,
          })),
          doctorBreakdown: report.doctorBreakdown.map((row) => ({
            doctorId: row.doctorId,
            gross: row.grossMinor / 100,
            refunds: row.refundMinor / 100,
            net: row.netMinor / 100,
            count: row.count,
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  "/admin/reports/financial/export",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = dateRangeQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid report query." });
        return;
      }

      const { db } = await getMongoConnection();
      await Promise.all([ensurePaymentIndexes(db), ensureRefundIndexes(db)]);

      const report = await buildFinancialReport(db, {
        from: parsed.data.from,
        to: parsed.data.to,
      });
      sendCsv(
        response,
        "ProCare-financial-report.csv",
        toCsv(financialReportToCsvRows(report)),
      );
    } catch (error) {
      next(error);
    }
  },
);

export default router;
