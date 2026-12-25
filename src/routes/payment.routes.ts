import { Router, type Request, type RequestHandler, type Response } from "express";
import { ObjectId, type Document } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getAuthConfig, getPaymentConfig } from "../config/env.js";
import {
  acquireAppointmentLifecycleGuard,
  APPOINTMENT_COLLECTION,
} from "../lib/appointments.js";
import {
  ensurePaymentIndexes,
  generateTranId,
  initiateSslCommerzSession,
  initPaymentSchema,
  isHighRiskValidation,
  isSslCommerzValidationMatch,
  PAYMENT_COLLECTION,
  PAYMENT_CURRENCY,
  paymentListQuerySchema,
  validateSslCommerzTransaction,
  verifySslCommerzFailureOrCancel,
} from "../lib/payments.js";
import {
  appointmentCancelledEvents,
  paymentConfirmedEvents,
  persistNotificationsSafely,
} from "../lib/notifications.js";
import { canDownloadReceipt, createReceiptPdf } from "../lib/receipts.js";
import {
  calculateCommissionSnapshot,
  ensureCommissionIndexes,
  resolveCommissionConfig,
} from "../lib/commission.js";
import { toMinor } from "../lib/money.js";
import { ensureScheduleIndexes, SCHEDULE_COLLECTION } from "../lib/slots.js";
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

class PaymentInitiationConflictError extends Error {
  constructor() {
    super("Appointment changed before payment initiation.");
    this.name = "PaymentInitiationConflictError";
  }
}

function getCallbackField(request: Request, key: string): string {
  const body = request.body as Record<string, unknown> | undefined;
  if (body && typeof body[key] === "string") return body[key].trim();
  const queryValue = request.query[key];
  return typeof queryValue === "string" ? queryValue.trim() : "";
}

function sendCallbackOutcome(
  request: Request,
  response: Response,
  outcome: "success" | "fail" | "cancel",
  tranId: string,
  statusCode = 200,
) {
  const acceptsJson = request.headers.accept?.includes("application/json");
  if (acceptsJson || request.path === "/ipn") {
    response.status(statusCode).json({ success: outcome === "success", outcome, tranId });
    return;
  }
  const { CLIENT_URL } = getAuthConfig();
  const target = new URL(`/payment/${outcome}`, CLIENT_URL);
  if (tranId) target.searchParams.set("tranId", tranId);
  response.redirect(303, target.toString());
}

function toValidDate(value: unknown): Date | undefined {
  const date =
    value instanceof Date
      ? value
      : typeof value === "string" || typeof value === "number"
        ? new Date(value)
        : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : undefined;
}

function formatDhakaDate(value: Date): string {
  return new Intl.DateTimeFormat("en-BD", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

async function notifyVerifiedPaymentSafely(
  db: Awaited<ReturnType<typeof getMongoConnection>>["db"],
  payment: { _id?: unknown; appointmentId?: unknown; patientId?: unknown },
): Promise<void> {
  const paymentId = payment._id;
  const appointmentId = payment.appointmentId;
  const patientId = payment.patientId;
  if (
    !(paymentId instanceof ObjectId) ||
    !(appointmentId instanceof ObjectId) ||
    !(patientId instanceof ObjectId)
  ) {
    console.warn("Verified payment notification references were unavailable.");
    return;
  }

  try {
    const verifiedPayment = await db.collection(PAYMENT_COLLECTION).findOne({
      _id: paymentId,
      appointmentId,
      patientId,
      paymentStatus: "paid",
    });
    if (!verifiedPayment) return;

    const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
      { _id: appointmentId, patientId },
      { projection: { doctorUserId: 1 } },
    );
    if (!(appointment?.doctorUserId instanceof ObjectId)) {
      console.warn("Verified payment notification recipient was unavailable.");
      return;
    }

    await persistNotificationsSafely(db, paymentConfirmedEvents({
      paymentId,
      patientId,
      doctorUserId: appointment.doctorUserId,
    }));
  } catch {
    console.warn("Verified payment notification preparation failed.");
  }
}

// Success callback এবং IPN একই idempotent server-side validation ব্যবহার করে।
async function processValidatedSuccess(tranId: string, valId: string) {
  const { client, db } = await getMongoConnection();
  await Promise.all([
    ensurePaymentIndexes(db),
    ensureScheduleIndexes(db),
    // Transaction শুরুর আগেই commission index তৈরি।
    ensureCommissionIndexes(db),
  ]);

  const payments = db.collection(PAYMENT_COLLECTION);
  const appointments = db.collection(APPOINTMENT_COLLECTION);
  const schedules = db.collection(SCHEDULE_COLLECTION);

  const payment = await payments.findOne({ tranId });
  if (!payment) return { outcome: "not_found" as const };
  if (payment.paymentStatus === "paid") {
    await notifyVerifiedPaymentSafely(db, payment);
    return { outcome: "already_paid" as const };
  }
  if (!valId) return { outcome: "invalid" as const };

  const paymentConfig = getPaymentConfig();
  const validation = await validateSslCommerzTransaction({
    baseUrl: paymentConfig.SSLCOMMERZ_BASE_URL,
    storeId: paymentConfig.SSLCOMMERZ_STORE_ID,
    storePasswd: paymentConfig.SSLCOMMERZ_STORE_PASSWD,
    valId,
  });

  if (
    !validation ||
    !isSslCommerzValidationMatch(validation, {
      tranId: String(payment.tranId),
      amount: Number(payment.amount),
      currency: String(payment.currency),
    })
  ) {
    await payments.updateOne(
      { _id: payment._id, paymentStatus: "initiated" },
      {
        $set: {
          paymentStatus: "failed",
          gatewayStatus: typeof validation?.status === "string" ? validation.status : "VALIDATION_FAILED",
          updatedAt: new Date(),
        },
      },
    );
    return { outcome: "invalid" as const };
  }

  const now = new Date();
  const gatewayStatus = typeof validation.status === "string" ? validation.status : "VALID";

  if (isHighRiskValidation(validation)) {
    await payments.updateOne(
      { _id: payment._id, paymentStatus: "initiated" },
      {
        $set: {
          paymentStatus: "review",
          valId,
          gatewayStatus,
          reconciliationRequired: true,
          reconciliationNote: "High risk transaction (risk_level=1) requires manual review.",
          validatedAt: now,
          updatedAt: now,
        },
      },
    );
    return { outcome: "review" as const };
  }

  let resultState: "paid" | "already_paid" = "paid";
  let reviewRequired = false;

  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const freshPayment = await payments.findOne({ _id: payment._id }, { session });
      if (!freshPayment || freshPayment.paymentStatus === "paid") {
        resultState = "already_paid";
        return;
      }

      const slotUpdate = await schedules.updateOne(
        {
          doctorId: freshPayment.doctorId,
          slots: {
            $elemMatch: {
              slotId: freshPayment.slotId,
              state: "held",
              holdOwner: freshPayment.patientId,
              expiresAt: { $gt: now },
            },
          },
        },
        {
          $set: {
            "slots.$.state": "booked",
            "slots.$.expiresAt": null,
            "slots.$.updatedAt": now,
            updatedAt: now,
          },
        },
        { session },
      );

      const apptUpdate = await appointments.updateOne(
        {
          _id: freshPayment.appointmentId,
          patientId: freshPayment.patientId,
          doctorId: freshPayment.doctorId,
          slotId: freshPayment.slotId,
          status: "pending",
          holdExpiresAt: { $gt: now },
        },
        {
          $set: {
            status: "confirmed",
            updatedAt: now,
          },
          $inc: { lifecycleVersion: 1 },
        },
        { session },
      );

      if (slotUpdate.matchedCount !== 1 || apptUpdate.matchedCount !== 1) {
        // Hold মেয়াদোত্তীর্ণ বা appointment cancelled হলে slot/booking না বদলে review-তে পাঠাই।
        reviewRequired = true;
        throw new Error("Late or expired hold payment");
      }

      // Commission snapshot একবারই হিসাব হয় — পরে config বদলালেও এই transaction অপরিবর্তিত থাকে।
      const commissionConfig = await resolveCommissionConfig(db, now);
      const commissionSnapshot = calculateCommissionSnapshot(
        toMinor(Number(freshPayment.amount)),
        commissionConfig,
        now,
      );

      await payments.updateOne(
        { _id: freshPayment._id, paymentStatus: { $ne: "paid" } },
        {
          $set: {
            paymentStatus: "paid",
            valId,
            gatewayStatus,
            reconciliationRequired: false,
            reconciliationNote: null,
            validatedAt: now,
            commission: commissionSnapshot,
            updatedAt: now,
          },
        },
        { session },
      );
    });
  } catch (error) {
    if (!reviewRequired) throw error;
    await payments.updateOne(
      { _id: payment._id, paymentStatus: { $ne: "paid" } },
      {
        $set: {
          paymentStatus: "review",
          valId,
          gatewayStatus,
          reconciliationRequired: true,
          reconciliationNote: "Payment validated after hold expiry or appointment cancellation.",
          validatedAt: now,
          updatedAt: now,
        },
      },
    );
    return { outcome: "review" as const };
  } finally {
    await session.endSession();
  }

  if (resultState === "paid" || resultState === "already_paid") {
    await notifyVerifiedPaymentSafely(db, payment);
  }
  return { outcome: resultState };
}

async function processFailureOrCancel(tranId: string, kind: "failed" | "cancelled") {
  const { client, db } = await getMongoConnection();
  await Promise.all([ensurePaymentIndexes(db), ensureScheduleIndexes(db)]);

  const payments = db.collection(PAYMENT_COLLECTION);
  const appointments = db.collection(APPOINTMENT_COLLECTION);
  const schedules = db.collection(SCHEDULE_COLLECTION);

  const payment = await payments.findOne({ tranId });
  if (!payment) return { outcome: "not_found" as const };
  if (payment.paymentStatus === "paid") return { outcome: "already_paid" as const };
  if (payment.paymentStatus !== "initiated") return { outcome: kind };

  const paymentConfig = getPaymentConfig();
  const gatewayConfirmed = await verifySslCommerzFailureOrCancel({
    baseUrl: paymentConfig.SSLCOMMERZ_BASE_URL,
    storeId: paymentConfig.SSLCOMMERZ_STORE_ID,
    storePasswd: paymentConfig.SSLCOMMERZ_STORE_PASSWD,
    tranId,
    expectedKind: kind,
  });

  if (!gatewayConfirmed) {
    return { outcome: "unverified" as const };
  }

  const now = new Date();
  const session = client.startSession();
  let cancelledAppointment: {
    appointmentId: ObjectId;
    patientId: ObjectId;
    doctorUserId: ObjectId;
  } | undefined;
  try {
    await session.withTransaction(async () => {
      cancelledAppointment = undefined;
      const updatedPayment = await payments.updateOne(
        { _id: payment._id, paymentStatus: "initiated" },
        {
          $set: {
            paymentStatus: kind,
            gatewayStatus: kind.toUpperCase(),
            updatedAt: now,
          },
        },
        { session },
      );

      if (updatedPayment.matchedCount !== 1) return;

      const appointmentForNotification = await appointments.findOne(
        {
          _id: payment.appointmentId,
          patientId: payment.patientId,
          status: "pending",
        },
        { projection: { doctorUserId: 1 }, session },
      );
      const cancelled = await appointments.updateOne(
        {
          _id: payment.appointmentId,
          patientId: payment.patientId,
          doctorId: payment.doctorId,
          slotId: payment.slotId,
          status: "pending",
        },
        {
          $set: {
            status: "cancelled",
            cancelledAt: now,
            cancellationReason: kind === "failed" ? "Payment failed" : "Payment cancelled",
            updatedAt: now,
          },
          $inc: { lifecycleVersion: 1 },
        },
        { session },
      );
      if (
        cancelled.matchedCount === 1 &&
        appointmentForNotification?.doctorUserId instanceof ObjectId &&
        payment.appointmentId instanceof ObjectId &&
        payment.patientId instanceof ObjectId
      ) {
        cancelledAppointment = {
          appointmentId: payment.appointmentId,
          patientId: payment.patientId,
          doctorUserId: appointmentForNotification.doctorUserId,
        };
      }

      await schedules.updateOne(
        {
          doctorId: payment.doctorId,
          slots: {
            $elemMatch: {
              slotId: payment.slotId,
              state: "held",
              holdOwner: payment.patientId,
            },
          },
        },
        {
          $set: {
            "slots.$.state": "available",
            "slots.$.holdOwner": null,
            "slots.$.expiresAt": null,
            "slots.$.updatedAt": now,
            updatedAt: now,
          },
        },
        { session },
      );
    });
  } finally {
    await session.endSession();
  }

  if (cancelledAppointment) {
    await persistNotificationsSafely(db, appointmentCancelledEvents(cancelledAppointment));
  }
  return { outcome: kind };
}

// Pending appointment-এর জন্য server-calculated amount ও currency দিয়ে SSLCommerz checkout শুরু করি।
router.post(
  "/init",
  privateNoStore,
  requireAuth,
  requireRole("user", "doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = initPaymentSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid payment initiation request." });
        return;
      }

      const patientIdStr = request.authUser?.id;
      if (!patientIdStr || !ObjectId.isValid(patientIdStr)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const patientId = new ObjectId(patientIdStr);
      const appointmentId = new ObjectId(parsed.data.appointmentId);
      const { client, db } = await getMongoConnection();
      await Promise.all([ensurePaymentIndexes(db), ensureScheduleIndexes(db)]);

      const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne({ _id: appointmentId });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (!(appointment.patientId instanceof ObjectId) || !appointment.patientId.equals(patientId)) {
        response.status(403).json({ success: false, message: "Access denied." });
        return;
      }
      if (appointment.status !== "pending") {
        response.status(409).json({ success: false, message: "Only pending appointments can be paid." });
        return;
      }

      const now = new Date();
      const holdExpiresAt =
        appointment.holdExpiresAt instanceof Date
          ? appointment.holdExpiresAt
          : new Date(String(appointment.holdExpiresAt));
      if (Number.isNaN(holdExpiresAt.getTime()) || holdExpiresAt.getTime() <= now.getTime()) {
        response.status(409).json({ success: false, message: "Appointment hold has expired." });
        return;
      }

      const payments = db.collection(PAYMENT_COLLECTION);

      const amount = Number(appointment.fee);
      if (!Number.isFinite(amount) || amount <= 0) {
        response.status(400).json({ success: false, message: "Invalid appointment fee." });
        return;
      }

      const paymentConfig = getPaymentConfig();
      const authConfig = getAuthConfig();
      const apiPublicUrl = (paymentConfig.API_PUBLIC_URL ?? authConfig.BETTER_AUTH_URL).replace(/\/$/, "");
      const tranId = generateTranId();

      const userDoc = await db.collection("user").findOne(
        { _id: patientId },
        { projection: { name: 1, email: 1 } },
      );

      let paymentReservation:
        | { kind: "existing"; payment: Document }
        | { kind: "inserted"; paymentId: ObjectId };
      const session = client.startSession();
      try {
        const transactionReservation = await session.withTransaction(async () => {
          const existing = await payments.findOne(
            {
              appointmentId,
              paymentStatus: { $in: ["initiated", "paid"] },
            },
            { session },
          );
          if (existing) return { kind: "existing" as const, payment: existing };

          const activeHold = await db.collection(SCHEDULE_COLLECTION).findOne(
            {
              doctorId: appointment.doctorId,
              slots: {
                $elemMatch: {
                  slotId: appointment.slotId,
                  state: "held",
                  holdOwner: patientId,
                  expiresAt: { $gt: now },
                },
              },
            },
            { projection: { _id: 1 }, session },
          );
          if (!activeHold) throw new PaymentInitiationConflictError();

          const guarded = await acquireAppointmentLifecycleGuard(
            db,
            session,
            {
              _id: appointmentId,
              patientId,
              doctorId: appointment.doctorId,
              slotId: appointment.slotId,
              status: "pending",
              holdExpiresAt: { $gt: now },
            },
            now,
          );
          if (!guarded) throw new PaymentInitiationConflictError();

          const paymentInsert = await payments.insertOne({
            appointmentId,
            bookingReference: String(appointment.bookingReference),
            patientId,
            doctorId: appointment.doctorId,
            // Appointment-এর facilityId payment-এ রাখি — facility revenue linkage।
            facilityId: appointment.facilityId instanceof ObjectId ? appointment.facilityId : null,
            slotId: String(appointment.slotId),
            tranId,
            valId: null,
            gatewayUrl: null,
            amount,
            currency: PAYMENT_CURRENCY,
            paymentStatus: "initiated",
            gatewayStatus: null,
            reconciliationRequired: false,
            reconciliationNote: null,
            validatedAt: null,
            createdAt: now,
            updatedAt: now,
          }, { session });
          return { kind: "inserted" as const, paymentId: paymentInsert.insertedId };
        });
        if (!transactionReservation) throw new Error("Payment reservation transaction returned no result.");
        paymentReservation = transactionReservation;
      } catch (error) {
        if (error instanceof PaymentInitiationConflictError) {
          response.status(409).json({
            success: false,
            message: "Appointment or active slot hold changed before payment initiation.",
          });
          return;
        }
        if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
          const existing = await payments.findOne({
            appointmentId,
            paymentStatus: { $in: ["initiated", "paid"] },
          });
          if (existing?.paymentStatus === "paid") {
            response.status(409).json({ success: false, message: "Appointment is already paid." });
            return;
          }
          if (existing?.paymentStatus === "initiated" && typeof existing.gatewayUrl === "string" && existing.gatewayUrl) {
            response.status(200).json({
              success: true,
              data: {
                tranId: existing.tranId,
                amount: existing.amount,
                currency: existing.currency,
                gatewayUrl: existing.gatewayUrl,
              },
            });
            return;
          }
          response.status(409).json({
            success: false,
            message: "Payment initiation is already in progress.",
          });
          return;
        }
        throw error;
      } finally {
        await session.endSession();
      }

      if (paymentReservation.kind === "existing") {
        const existing = paymentReservation.payment;
        if (existing.paymentStatus === "paid") {
          response.status(409).json({ success: false, message: "Appointment is already paid." });
          return;
        }
        if (typeof existing.gatewayUrl === "string" && existing.gatewayUrl) {
          response.status(200).json({
            success: true,
            data: {
              tranId: existing.tranId,
              amount: existing.amount,
              currency: existing.currency,
              gatewayUrl: existing.gatewayUrl,
            },
          });
          return;
        }
        response.status(409).json({
          success: false,
          message: "Payment initiation is already in progress.",
        });
        return;
      }

      // Gateway network call database transaction-এর বাইরে রাখি।
      const initResult = await initiateSslCommerzSession({
        baseUrl: paymentConfig.SSLCOMMERZ_BASE_URL,
        storeId: paymentConfig.SSLCOMMERZ_STORE_ID,
        storePasswd: paymentConfig.SSLCOMMERZ_STORE_PASSWD,
        amount,
        currency: PAYMENT_CURRENCY,
        tranId,
        apiPublicUrl,
        customerName: typeof userDoc?.name === "string" && userDoc.name.trim() ? userDoc.name : "ProCare Patient",
        customerEmail: request.authUser?.email ?? "patient@procare.test",
      });

      if (!initResult.ok || !initResult.gatewayUrl) {
        await payments.updateOne(
          { _id: paymentReservation.paymentId, paymentStatus: "initiated" },
          {
            $set: {
              paymentStatus: "failed",
              gatewayStatus: initResult.reason ?? "INIT_FAILED",
              updatedAt: new Date(),
            },
          },
        );
        response.status(502).json({
          success: false,
          message: "Payment gateway initialization failed.",
        });
        return;
      }

      await payments.updateOne(
        { _id: paymentReservation.paymentId, paymentStatus: "initiated" },
        { $set: { gatewayUrl: initResult.gatewayUrl, updatedAt: new Date() } },
      );

      response.status(201).json({
        success: true,
        data: {
          tranId,
          amount,
          currency: PAYMENT_CURRENCY,
          gatewayUrl: initResult.gatewayUrl,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.post("/success", async (request, response, next) => {
  try {
    const tranId = getCallbackField(request, "tran_id");
    const valId = getCallbackField(request, "val_id");
    if (!tranId) {
      sendCallbackOutcome(request, response, "fail", "", 400);
      return;
    }
    const result = await processValidatedSuccess(tranId, valId);
    if (result.outcome === "paid" || result.outcome === "already_paid") {
      sendCallbackOutcome(request, response, "success", tranId, 200);
      return;
    }
    sendCallbackOutcome(request, response, "fail", tranId, result.outcome === "not_found" ? 404 : 409);
  } catch (error) {
    next(error);
  }
});

router.post("/ipn", async (request, response, next) => {
  try {
    const tranId = getCallbackField(request, "tran_id");
    const valId = getCallbackField(request, "val_id");
    const status = getCallbackField(request, "status").toUpperCase();
    if (!tranId) {
      response.status(400).json({ success: false, message: "Missing tran_id." });
      return;
    }
    if (status === "FAILED") {
      const failRes = await processFailureOrCancel(tranId, "failed");
      response.status(failRes.outcome === "not_found" ? 404 : 200).json({ success: true, outcome: failRes.outcome, tranId });
      return;
    }
    if (status === "CANCELLED") {
      const cancelRes = await processFailureOrCancel(tranId, "cancelled");
      response.status(cancelRes.outcome === "not_found" ? 404 : 200).json({ success: true, outcome: cancelRes.outcome, tranId });
      return;
    }
    const result = await processValidatedSuccess(tranId, valId);
    response.status(result.outcome === "not_found" ? 404 : 200).json({
      success: result.outcome === "paid" || result.outcome === "already_paid",
      outcome: result.outcome,
      tranId,
    });
  } catch (error) {
    next(error);
  }
});

router.post("/fail", async (request, response, next) => {
  try {
    const tranId = getCallbackField(request, "tran_id");
    if (!tranId) {
      sendCallbackOutcome(request, response, "fail", "", 400);
      return;
    }
    const result = await processFailureOrCancel(tranId, "failed");
    const statusCode =
      result.outcome === "not_found" ? 404 : result.outcome === "unverified" ? 409 : 200;
    sendCallbackOutcome(request, response, result.outcome === "already_paid" ? "success" : "fail", tranId, statusCode);
  } catch (error) {
    next(error);
  }
});

router.post("/cancel", async (request, response, next) => {
  try {
    const tranId = getCallbackField(request, "tran_id");
    if (!tranId) {
      sendCallbackOutcome(request, response, "cancel", "", 400);
      return;
    }
    const result = await processFailureOrCancel(tranId, "cancelled");
    const statusCode =
      result.outcome === "not_found" ? 404 : result.outcome === "unverified" ? 409 : 200;
    sendCallbackOutcome(request, response, result.outcome === "already_paid" ? "success" : "cancel", tranId, statusCode);
  } catch (error) {
    next(error);
  }
});

// Patient-এর নিজের payment history।
router.get("/me", privateNoStore, requireAuth, async (request, response, next) => {
  try {
    const parsed = paymentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid payment query." });
      return;
    }

    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { page, limit } = parsed.data;
    const { db } = await getMongoConnection();
    await ensurePaymentIndexes(db);
    const payments = db.collection(PAYMENT_COLLECTION);
    const filter = { patientId: new ObjectId(userId) };

    const [items, total] = await Promise.all([
      payments.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      payments.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map(({ _id, appointmentId, patientId, doctorId, ...rest }) => ({
        id: String(_id),
        appointmentId: String(appointmentId),
        patientId: String(patientId),
        doctorId: String(doctorId),
        ...rest,
      })),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

// /success, /fail বা /cancel পেজ থেকে server-side verified payment ও appointment status পড়া।
router.get("/status/:tranId", privateNoStore, requireAuth, async (request, response, next) => {
  try {
    const tranId = request.params.tranId;
    if (typeof tranId !== "string" || !tranId.trim()) {
      response.status(400).json({ success: false, message: "Invalid transaction ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensurePaymentIndexes(db);
    const payment = await db.collection(PAYMENT_COLLECTION).findOne({ tranId: tranId.trim() });
    if (!payment) {
      response.status(404).json({ success: false, message: "Payment record not found." });
      return;
    }

    const actorId = request.authUser?.id;
    const isAdmin = request.authUser?.role === "admin";
    if (!isAdmin && String(payment.patientId) !== actorId) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }

    const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
      { _id: payment.appointmentId },
      { projection: { status: 1, bookingReference: 1, startAt: 1, mode: 1 } },
    );

    response.json({
      success: true,
      data: {
        tranId: payment.tranId,
        bookingReference: payment.bookingReference,
        amount: payment.amount,
        currency: payment.currency,
        paymentStatus: payment.paymentStatus,
        reconciliationRequired: Boolean(payment.reconciliationRequired),
        appointmentId: String(payment.appointmentId),
        appointmentStatus: appointment?.status ?? null,
        validatedAt: payment.validatedAt ?? null,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.get(
  "/appointments/:appointmentId/receipt",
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
      response.status(400).json({ success: false, message: "Invalid receipt request." });
      return;
    }

    const appointmentObjectId = new ObjectId(appointmentId);
    const patientId = new ObjectId(actorId);
    const { db } = await getMongoConnection();
    await ensurePaymentIndexes(db);

    const appointment = await db
      .collection(APPOINTMENT_COLLECTION)
      .findOne({ _id: appointmentObjectId });
    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }
    if (!canDownloadReceipt(actorId, appointment.patientId)) {
      response.status(403).json({ success: false, message: "Only the owning patient can download this receipt." });
      return;
    }

    const payment = await db.collection(PAYMENT_COLLECTION).findOne({
      appointmentId: appointmentObjectId,
      patientId,
      paymentStatus: "paid",
      },
    );
    if (!payment) {
      response.status(409).json({ success: false, message: "A verified paid transaction is required for a receipt." });
      return;
    }

    const consultationAt = toValidDate(appointment.startAt);
    const paidAt = toValidDate(payment.validatedAt);
    const amount = Number(payment.amount);
    if (
      !consultationAt ||
      !paidAt ||
      typeof appointment.bookingReference !== "string" ||
      typeof appointment.doctorName !== "string" ||
      !appointment.doctorName.trim() ||
      typeof payment.tranId !== "string" ||
      typeof payment.currency !== "string" ||
      !Number.isFinite(amount) ||
      amount <= 0
    ) {
      response.status(409).json({ success: false, message: "Required verified receipt details are unavailable." });
      return;
    }

    const pdf = await createReceiptPdf({
      bookingReference: appointment.bookingReference,
      consultationAt: formatDhakaDate(consultationAt),
      doctorName: appointment.doctorName,
      amount: amount.toFixed(2),
      currency: payment.currency,
      transactionId: payment.tranId,
      paidAt: formatDhakaDate(paidAt),
    });
    const safeReference = appointment.bookingReference.replace(/[^A-Za-z0-9_-]/g, "");

    response
      .status(200)
      .set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="ProCare-receipt-${safeReference}.pdf"`,
        "Content-Length": String(pdf.length),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      })
      .send(pdf);
  } catch (error) {
    next(error);
  }
});

// Admin reconciliation queue (late বা expired hold payment যাচাইয়ের জন্য; কোনো clinical detail নেই)।
router.get(
  "/admin/reconciliation",
  privateNoStore,
  requireAuth,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const parsed = paymentListQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid query." });
        return;
      }

      const { page, limit } = parsed.data;
      const { db } = await getMongoConnection();
      await ensurePaymentIndexes(db);
      const payments = db.collection(PAYMENT_COLLECTION);
      const filter = { reconciliationRequired: true };

      const [items, total] = await Promise.all([
        payments.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
        payments.countDocuments(filter),
      ]);

      response.json({
        success: true,
        data: items.map(({ _id, appointmentId, patientId, doctorId, ...rest }) => ({
          id: String(_id),
          appointmentId: String(appointmentId),
          patientId: String(patientId),
          doctorId: String(doctorId),
          ...rest,
        })),
        total,
        page,
        limit,
      });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
