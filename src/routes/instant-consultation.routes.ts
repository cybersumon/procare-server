import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  APPOINTMENT_COLLECTION,
  ensureAppointmentIndexes,
  generateBookingReference,
} from "../lib/appointments.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  buildInstantAppointmentDocument,
  computeQueuePosition,
  DEFAULT_INSTANT_CAPACITY,
  ensureInstantConsultationIndexes,
  generateInstantReference,
  INSTANT_CONSULTATION_COLLECTION,
  INSTANT_REQUEST_TTL_MS,
  instantAvailabilitySchema,
  instantRequestCancelSchema,
  instantRequestCreateSchema,
  instantRequestDecisionSchema,
  isDoctorAcceptingInstant,
  isDoctorInstantEligible,
  isInstantRequestExpired,
  serializeInstantRequest,
  type InstantConsultationDocument,
} from "../lib/instant-consultations.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
router.use((_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
});
router.use(requireAuth);

/** Doctor-এর instant consultation সেটিংস ও বর্তমান অবস্থা। */
async function loadDoctorInstantState(
  db: Awaited<ReturnType<typeof getMongoConnection>>["db"],
  doctorId: ObjectId,
) {
  const doctor = await db.collection(DOCTOR_COLLECTION).findOne({ _id: doctorId });
  if (!doctor) return null;

  const account = await db
    .collection("user")
    .findOne({ _id: doctor.userId }, { projection: { accountStatus: 1, role: 1 } });

  const activeAccepted = await db
    .collection(INSTANT_CONSULTATION_COLLECTION)
    .countDocuments({ doctorId, status: "accepted" });

  const eligible = isDoctorInstantEligible({
    verificationStatus: doctor.verificationStatus,
    verifiedBadge: doctor.verifiedBadge,
    accountStatus: account?.accountStatus,
  });

  const accepting = isDoctorAcceptingInstant(
    {
      verificationStatus: doctor.verificationStatus,
      verifiedBadge: doctor.verifiedBadge,
      accountStatus: account?.accountStatus,
      instantConsultation: doctor.instantConsultation as
        | { enabled?: unknown; capacity?: unknown }
        | null
        | undefined,
    },
    activeAccepted,
  );

  const settings = (doctor.instantConsultation ?? {}) as {
    enabled?: unknown;
    capacity?: unknown;
  };

  return {
    doctor,
    eligible,
    accepting,
    enabled: settings.enabled === true,
    capacity:
      typeof settings.capacity === "number" && Number.isInteger(settings.capacity)
        ? settings.capacity
        : DEFAULT_INSTANT_CAPACITY,
    activeAccepted,
  };
}

/**
 * GET /api/instant-consultations/availability/:doctorId
 * Public নয় — authenticated যেকোনো role দেখতে পারেন, কিন্তু শুধু প্রকৃত অবস্থা।
 * "Available Now" কেবল eligible + enabled + capacity থাকলেই true।
 */
router.get("/availability/:doctorId", async (request, response, next) => {
  try {
    const doctorId = request.params.doctorId;
    if (typeof doctorId !== "string" || !ObjectId.isValid(doctorId)) {
      response.status(400).json({ success: false, message: "Invalid doctor ID." });
      return;
    }
    const { db } = await getMongoConnection();
    const state = await loadDoctorInstantState(db, new ObjectId(doctorId));
    if (!state) {
      response.status(404).json({ success: false, message: "Doctor not found." });
      return;
    }
    response.json({
      success: true,
      data: {
        doctorId,
        eligible: state.eligible,
        enabled: state.enabled,
        accepting: state.accepting,
        capacity: state.capacity,
        activeAccepted: state.activeAccepted,
        fee: state.doctor.consultationFee,
      },
    });
  } catch (error) {
    next(error);
  }
});

/** Doctor নিজের instant consultation সেটিংস পড়েন। */
router.get("/me/settings", requireRole("doctor"), async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    const doctor = await db.collection(DOCTOR_COLLECTION).findOne({ userId: new ObjectId(userId) });
    if (!doctor) {
      response.status(404).json({ success: false, message: "Doctor profile not found." });
      return;
    }
    const state = await loadDoctorInstantState(db, doctor._id);
    if (!state) {
      response.status(404).json({ success: false, message: "Doctor profile not found." });
      return;
    }
    response.json({
      success: true,
      data: {
        eligible: state.eligible,
        enabled: state.enabled,
        accepting: state.accepting,
        capacity: state.capacity,
        activeAccepted: state.activeAccepted,
      },
    });
  } catch (error) {
    next(error);
  }
});

/** Doctor instant consultation চালু/বন্ধ করেন ও capacity নির্ধারণ করেন। */
router.put("/me/settings", requireRole("doctor"), async (request, response, next) => {
  try {
    const parsed = instantAvailabilitySchema.safeParse(request.body);
    const userId = request.authUser?.id;
    if (!parsed.success || !userId || !ObjectId.isValid(userId)) {
      response.status(400).json({ success: false, message: "Invalid instant consultation settings." });
      return;
    }
    const { db } = await getMongoConnection();
    const doctor = await db.collection(DOCTOR_COLLECTION).findOne({ userId: new ObjectId(userId) });
    if (!doctor) {
      response.status(404).json({ success: false, message: "Doctor profile not found." });
      return;
    }

    // Eligibility ছাড়া চালু করা যাবে না — অনুমোদিত নয় এমন doctor "Available Now" দেখাতে পারবেন না।
    const account = await db
      .collection("user")
      .findOne({ _id: doctor.userId }, { projection: { accountStatus: 1 } });
    const eligible = isDoctorInstantEligible({
      verificationStatus: doctor.verificationStatus,
      verifiedBadge: doctor.verifiedBadge,
      accountStatus: account?.accountStatus,
    });
    if (parsed.data.enabled && !eligible) {
      response.status(403).json({
        success: false,
        message: "Only approved, verified doctors can enable instant consultation.",
      });
      return;
    }

    const capacity = parsed.data.capacity ?? DEFAULT_INSTANT_CAPACITY;
    await db.collection(DOCTOR_COLLECTION).updateOne(
      { _id: doctor._id },
      {
        $set: {
          instantConsultation: { enabled: parsed.data.enabled, capacity },
          updatedAt: new Date(),
        },
      },
    );

    const state = await loadDoctorInstantState(db, doctor._id);
    response.json({
      success: true,
      data: {
        eligible: state?.eligible ?? eligible,
        enabled: parsed.data.enabled,
        accepting: state?.accepting ?? false,
        capacity,
        activeAccepted: state?.activeAccepted ?? 0,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/instant-consultations
 * Patient একটি instant request পাঠান। Duplicate pending request প্রতিরোধ করা হয়
 * (unique partial index + pre-check)। Fee doctor-এর প্রকৃত consultationFee থেকে নেওয়া হয়।
 */
router.post("/", requireRole("user"), async (request, response, next) => {
  try {
    const parsed = instantRequestCreateSchema.safeParse(request.body);
    const patientIdStr = request.authUser?.id;
    if (!parsed.success || !patientIdStr || !ObjectId.isValid(patientIdStr)) {
      response.status(400).json({ success: false, message: "Invalid instant consultation request." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureInstantConsultationIndexes(db);

    const doctorId = new ObjectId(parsed.data.doctorId);
    const patientId = new ObjectId(patientIdStr);

    const state = await loadDoctorInstantState(db, doctorId);
    if (!state) {
      response.status(404).json({ success: false, message: "Doctor not found." });
      return;
    }
    if (!state.eligible) {
      response.status(403).json({
        success: false,
        message: "This doctor is not eligible for instant consultation.",
      });
      return;
    }
    if (!state.accepting) {
      response.status(409).json({
        success: false,
        message: "This doctor is not accepting instant consultations right now.",
      });
      return;
    }
    if (state.doctor.userId instanceof ObjectId && state.doctor.userId.equals(patientId)) {
      response.status(403).json({ success: false, message: "Cannot request a consultation with yourself." });
      return;
    }

    const collection = db.collection<InstantConsultationDocument>(INSTANT_CONSULTATION_COLLECTION);

    // পুরোনো মেয়াদোত্তীর্ণ pending request থাকলে সেটি expire করে দিই যাতে নতুন request আটকে না যায়।
    const now = new Date();
    await collection.updateMany(
      { patientId, doctorId, status: "pending", expiresAt: { $lte: now } },
      { $set: { status: "expired", updatedAt: now } },
    );

    const existingPending = await collection.findOne({ patientId, doctorId, status: "pending" });
    if (existingPending) {
      response.status(409).json({
        success: false,
        message: "You already have a pending instant consultation request with this doctor.",
        data: serializeInstantRequest(existingPending, { includePatient: true }),
      });
      return;
    }

    const patient = await db
      .collection("user")
      .findOne({ _id: patientId }, { projection: { name: 1 } });

    const doc: InstantConsultationDocument = {
      _id: new ObjectId(),
      reference: generateInstantReference(),
      patientId,
      doctorId,
      doctorUserId: state.doctor.userId as ObjectId,
      patientName: typeof patient?.name === "string" ? patient.name : "Patient",
      doctorName: String(state.doctor.name ?? "Doctor"),
      clinic: String(state.doctor.clinic ?? ""),
      fee: Number(state.doctor.consultationFee ?? 0),
      mode: "online",
      reason: parsed.data.reason,
      status: "pending",
      expiresAt: new Date(now.getTime() + INSTANT_REQUEST_TTL_MS),
      createdAt: now,
      updatedAt: now,
    };

    try {
      await collection.insertOne(doc);
    } catch (error) {
      // Unique partial index — concurrent duplicate request।
      if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        response.status(409).json({
          success: false,
          message: "You already have a pending instant consultation request with this doctor.",
        });
        return;
      }
      throw error;
    }

    response.status(201).json({
      success: true,
      data: serializeInstantRequest(doc, { includePatient: true }),
    });
  } catch (error) {
    next(error);
  }
});

/** Patient নিজের instant request-গুলো দেখেন (status + queue position)। */
router.get("/me", requireRole("user"), async (request, response, next) => {
  try {
    const patientIdStr = request.authUser?.id;
    if (!patientIdStr || !ObjectId.isValid(patientIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    await ensureInstantConsultationIndexes(db);
    const collection = db.collection<InstantConsultationDocument>(INSTANT_CONSULTATION_COLLECTION);
    const patientId = new ObjectId(patientIdStr);
    const now = new Date();

    // মেয়াদোত্তীর্ণ pending request-গুলো expire করি যাতে status সঠিক থাকে।
    await collection.updateMany(
      { patientId, status: "pending", expiresAt: { $lte: now } },
      { $set: { status: "expired", updatedAt: now } },
    );

    const items = await collection
      .find({ patientId })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();

    // প্রতিটি pending request-এর queue position হিসাব করি (একই doctor-এর pending list থেকে)।
    const doctorIds = Array.from(
      new Set(items.filter((item) => item.status === "pending").map((item) => String(item.doctorId))),
    );
    const pendingByDoctor = new Map<string, Array<{ _id?: unknown; createdAt?: unknown }>>();
    for (const doctorId of doctorIds) {
      const pending = await collection
        .find({ doctorId: new ObjectId(doctorId), status: "pending" })
        .sort({ createdAt: 1, _id: 1 })
        .project({ _id: 1, createdAt: 1 })
        .toArray();
      pendingByDoctor.set(doctorId, pending);
    }

    response.json({
      success: true,
      data: items.map((item) => ({
        ...serializeInstantRequest(item, { includePatient: true }),
        queuePosition:
          item.status === "pending"
            ? computeQueuePosition(
                pendingByDoctor.get(String(item.doctorId)) ?? [],
                String(item._id),
              )
            : null,
      })),
    });
  } catch (error) {
    next(error);
  }
});

/** Doctor-এর incoming instant request তালিকা। */
router.get("/doctor/incoming", requireRole("doctor"), async (request, response, next) => {
  try {
    const userIdStr = request.authUser?.id;
    if (!userIdStr || !ObjectId.isValid(userIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    await ensureInstantConsultationIndexes(db);
    const collection = db.collection<InstantConsultationDocument>(INSTANT_CONSULTATION_COLLECTION);
    const doctorUserId = new ObjectId(userIdStr);
    const now = new Date();

    await collection.updateMany(
      { doctorUserId, status: "pending", expiresAt: { $lte: now } },
      { $set: { status: "expired", updatedAt: now } },
    );

    const items = await collection
      .find({ doctorUserId, status: { $in: ["pending", "accepted"] } })
      .sort({ createdAt: 1 })
      .limit(50)
      .toArray();

    response.json({
      success: true,
      data: items.map((item) => serializeInstantRequest(item, { includePatient: true })),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/instant-consultations/:id/decision
 * Doctor accept বা reject করেন। Atomic — একই request দুবার accept করা যায় না।
 */
router.patch("/:id/decision", requireRole("doctor"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = instantRequestDecisionSchema.safeParse(request.body);
    const userIdStr = request.authUser?.id;
    if (
      typeof id !== "string" ||
      !ObjectId.isValid(id) ||
      !parsed.success ||
      !userIdStr ||
      !ObjectId.isValid(userIdStr)
    ) {
      response.status(400).json({ success: false, message: "Invalid decision request." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureInstantConsultationIndexes(db);
    const collection = db.collection<InstantConsultationDocument>(INSTANT_CONSULTATION_COLLECTION);
    const requestId = new ObjectId(id);
    const doctorUserId = new ObjectId(userIdStr);
    const now = new Date();

    const existing = await collection.findOne({ _id: requestId });
    if (!existing) {
      response.status(404).json({ success: false, message: "Instant consultation request not found." });
      return;
    }
    // Ownership — কেবল assigned doctor।
    if (!(existing.doctorUserId instanceof ObjectId) || !existing.doctorUserId.equals(doctorUserId)) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }

    // মেয়াদোত্তীর্ণ pending request accept করা যাবে না।
    if (isInstantRequestExpired(existing, now)) {
      await collection.updateOne(
        { _id: requestId, status: "pending" },
        { $set: { status: "expired", updatedAt: now } },
      );
      response.status(409).json({ success: false, message: "This request has expired." });
      return;
    }

    const nextStatus = parsed.data.action === "accept" ? "accepted" : "rejected";

    if (parsed.data.action === "accept") {
      // Capacity যাচাই — atomic update-এর আগে।
      const state = await loadDoctorInstantState(db, existing.doctorId);
      if (!state || !state.accepting) {
        response.status(409).json({
          success: false,
          message: "Instant consultation capacity is full or disabled.",
        });
        return;
      }
    }

    // Atomic transition — status pending থাকলেই কেবল বদলাবে (concurrent accept protection)।
    const update: Record<string, unknown> = {
      status: nextStatus,
      updatedAt: now,
      ...(parsed.data.note ? { decisionNote: parsed.data.note } : {}),
    };
    if (nextStatus === "accepted") update.acceptedAt = now;
    else update.rejectedAt = now;

    const updated = await collection.findOneAndUpdate(
      { _id: requestId, status: "pending" },
      { $set: update },
      { returnDocument: "after" },
    );

    if (!updated) {
      response.status(409).json({
        success: false,
        message: "This request is no longer pending.",
      });
      return;
    }

    // Accept হলে একটি pending appointment তৈরি করি — payment ছাড়া consultation শুরু হবে না।
    // Fee doctor-এর প্রকৃত consultationFee থেকে (client কখনো দেয় না)।
    let appointmentId: ObjectId | undefined;
    if (nextStatus === "accepted") {
      const doctor = await db.collection(DOCTOR_COLLECTION).findOne({ _id: existing.doctorId });
      const authoritativeFee = Number(doctor?.consultationFee ?? existing.fee);
      if (!Number.isFinite(authoritativeFee) || authoritativeFee <= 0) {
        response.status(409).json({
          success: false,
          message: "Doctor consultation fee is unavailable. Cannot create appointment.",
        });
        return;
      }

      const appointments = db.collection(APPOINTMENT_COLLECTION);
      await ensureAppointmentIndexes(db);
      const newAppointmentId = new ObjectId();
      const appointmentDoc = buildInstantAppointmentDocument({
        appointmentId: newAppointmentId,
        bookingReference: generateBookingReference(),
        patientId: existing.patientId,
        doctorId: existing.doctorId,
        doctorUserId: existing.doctorUserId,
        doctorName: existing.doctorName,
        clinic: existing.clinic,
        fee: authoritativeFee,
        reason: existing.reason,
        instantRequestId: requestId,
        now,
      });

      await appointments.insertOne(appointmentDoc);
      appointmentId = newAppointmentId;

      // Request-এ appointment linkage সংরক্ষণ করি।
      await collection.updateOne(
        { _id: requestId },
        { $set: { appointmentId: newAppointmentId, fee: authoritativeFee, updatedAt: now } },
      );
      updated.appointmentId = newAppointmentId;
      updated.fee = authoritativeFee;
    }

    response.json({
      success: true,
      data: {
        ...serializeInstantRequest(updated, { includePatient: true }),
        // Payment requirement স্পষ্ট — appointment pending থাকা পর্যন্ত consultation শুরু নয়।
        paymentRequired: nextStatus === "accepted",
        appointmentId: appointmentId ? String(appointmentId) : undefined,
      },
    });
  } catch (error) {
    next(error);
  }
});

/** Patient নিজের pending/accepted request বাতিল করেন। */
router.patch("/:id/cancel", requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = instantRequestCancelSchema.safeParse(request.body ?? {});
    const patientIdStr = request.authUser?.id;
    if (
      typeof id !== "string" ||
      !ObjectId.isValid(id) ||
      !parsed.success ||
      !patientIdStr ||
      !ObjectId.isValid(patientIdStr)
    ) {
      response.status(400).json({ success: false, message: "Invalid cancellation request." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureInstantConsultationIndexes(db);
    const collection = db.collection<InstantConsultationDocument>(INSTANT_CONSULTATION_COLLECTION);
    const requestId = new ObjectId(id);
    const patientId = new ObjectId(patientIdStr);
    const now = new Date();

    const existing = await collection.findOne({ _id: requestId });
    if (!existing) {
      response.status(404).json({ success: false, message: "Instant consultation request not found." });
      return;
    }
    if (!(existing.patientId instanceof ObjectId) || !existing.patientId.equals(patientId)) {
      response.status(403).json({ success: false, message: "Only the requesting patient can cancel." });
      return;
    }
    if (existing.status !== "pending" && existing.status !== "accepted") {
      response.status(409).json({
        success: false,
        message: "Only pending or accepted requests can be cancelled.",
      });
      return;
    }

    const updated = await collection.findOneAndUpdate(
      { _id: requestId, patientId, status: { $in: ["pending", "accepted"] } },
      {
        $set: {
          status: "cancelled",
          cancelledAt: now,
          cancellationReason: parsed.data.reason ?? "Cancelled by patient",
          updatedAt: now,
        },
      },
      { returnDocument: "after" },
    );

    if (!updated) {
      response.status(409).json({ success: false, message: "Request status changed. Please refresh." });
      return;
    }

    response.json({
      success: true,
      data: serializeInstantRequest(updated, { includePatient: true }),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
