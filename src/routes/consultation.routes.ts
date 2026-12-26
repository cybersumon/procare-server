import { Router, type NextFunction, type Response } from "express";
import { ObjectId, type Document } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getDailyApiKey } from "../config/env.js";
import { APPOINTMENT_COLLECTION } from "../lib/appointments.js";
import {
  DailyConfigurationUnavailableError,
  getMeetingReadiness,
  joinOnlineConsultationMeeting,
  MeetingNotReadyError,
  MeetingSetupInProgressError,
  startOnlineConsultationMeeting,
} from "../lib/consultation-meetings.js";
import { DailyProviderError } from "../lib/daily.js";
import { normalizePatientMedicalProfile } from "../lib/patient-medical-profile.js";
import {
  canAmendConsultation,
  canFinalizeConsultation,
  canJoinOnlineConsultationMeeting,
  canAccessAssignedConsultation,
  canReadConsultation,
  canReadSharedConsultation,
  canReadSharedMedicalProfile,
  canManageConsultationSharing,
  canStartOnlineConsultationMeeting,
  canWriteConsultation,
  CONSULTATION_COLLECTION,
  CONSULTATION_SHARE_COLLECTION,
  consultationAmendmentSchema,
  consultationSharingSchema,
  consultationHistoryQuerySchema,
  consultationInputSchema,
  ensureConsultationIndexes,
  ensureConsultationShareIndexes,
  isActiveConsultationShareStatus,
  isConsultationStatusAvailable,
  isFollowUpDateValid,
  resolvePrescriptionStatus,
} from "../lib/consultations.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  persistNotificationsSafely,
  prescriptionAvailableEvent,
} from "../lib/notifications.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";
import type { UserRole } from "../types/express.js";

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

interface AppointmentForConsultation extends Document {
  patientId: ObjectId;
  doctorUserId: ObjectId;
  status: string;
  mode: string;
  updatedAt?: Date;
}

interface ConsultationShareDocument extends Document {
  patientId: ObjectId;
  appointmentId: ObjectId;
  sharedConsultationIds?: ObjectId[];
  shareMedicalProfile?: boolean;
}

interface ConsultationAmendment {
  id: string;
  reason: string;
  amendedBy: ObjectId;
  amendedAt: Date;
  previous: {
    symptoms: string[];
    notes: string;
    diagnosis: string | null;
    clinicalAdvice: string | null;
    followUpDate: string | null;
    prescriptions: Array<Record<string, unknown>>;
    finalizedAt: Date | null;
  };
}

interface ConsultationDocument {
  _id?: ObjectId;
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
  symptoms: string[];
  notes: string;
  diagnosis?: string;
  clinicalAdvice?: string;
  followUpDate?: string;
  prescriptions: Array<Record<string, unknown>>;
  prescriptionStatus?: "draft" | "finalized";
  finalizedAt?: Date;
  finalizedBy?: ObjectId;
  amendments?: ConsultationAmendment[];
  createdAt?: Date;
  updatedAt?: Date;
}

function serializeConsultation(doc: Record<string, unknown>) {
  return {
    id: String(doc._id),
    appointmentId: String(doc.appointmentId),
    symptoms: doc.symptoms,
    notes: doc.notes,
    diagnosis: doc.diagnosis ?? null,
    clinicalAdvice: doc.clinicalAdvice ?? null,
    followUpDate: doc.followUpDate ?? null,
    prescriptions: doc.prescriptions,
    prescriptionStatus: doc.prescriptionStatus ?? "draft",
    finalizedAt: doc.finalizedAt ?? null,
    amendments: Array.isArray(doc.amendments) ? doc.amendments : [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Prescription reference — appointment booking reference থেকে deterministic। */
function prescriptionReference(bookingReference: unknown, appointmentId: string): string {
  if (typeof bookingReference === "string" && bookingReference) return `RX-${bookingReference}`;
  return `RX-${appointmentId.slice(-8).toUpperCase()}`;
}

function handleMeetingError(error: unknown, response: Response, next: NextFunction): void {
  if (
    error instanceof DailyConfigurationUnavailableError ||
    error instanceof DailyProviderError
  ) {
    response.status(503).json({
      success: false,
      message: "Video meetings are temporarily unavailable. Please retry.",
    });
    return;
  }
  if (error instanceof MeetingSetupInProgressError) {
    response.status(409).json({
      success: false,
      message: "Meeting setup is in progress. Please retry shortly.",
    });
    return;
  }
  if (error instanceof MeetingNotReadyError) {
    response.status(409).json({
      success: false,
      message: "A video meeting is not available for this appointment.",
    });
    return;
  }
  next(error);
}

function formatDhakaDate(value: unknown): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return "Not recorded";
  return new Intl.DateTimeFormat("en-BD", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

function getHistoryPipelineForConsultations(
  patientId: ObjectId,
  page: number,
  limit: number,
  consultationIds?: ObjectId[],
) {
  const match: Record<string, unknown> = { patientId };
  if (consultationIds) match._id = { $in: consultationIds };

  return [
    { $match: match },
    {
      $lookup: {
        from: APPOINTMENT_COLLECTION,
        localField: "appointmentId",
        foreignField: "_id",
        as: "appointment",
      },
    },
    { $unwind: "$appointment" },
    { $match: { "appointment.status": "completed" } },
    { $sort: { "appointment.startAt": -1, _id: -1 } },
    {
      $facet: {
        data: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          {
            $project: {
              _id: 0,
              consultationId: { $toString: "$_id" },
              appointmentId: { $toString: "$appointment._id" },
              date: "$appointment.startAt",
              doctorId: { $toString: "$appointment.doctorId" },
              doctorName: "$appointment.doctorName",
              clinic: "$appointment.clinic",
              mode: "$appointment.mode",
              symptoms: 1,
              notes: 1,
              diagnosis: 1,
              clinicalAdvice: 1,
              followUpDate: 1,
              prescriptions: 1,
              prescriptionStatus: 1,
              finalizedAt: 1,
              // privateNotes ইচ্ছাকৃতভাবে বাদ — doctor-only।
            },
          },
        ],
        total: [{ $count: "count" }],
      },
    },
  ];
}

async function getPatientHistory(
  db: Awaited<ReturnType<typeof getMongoConnection>>["db"],
  patientId: ObjectId,
  page: number,
  limit: number,
  consultationIds?: ObjectId[],
) {
  await ensureConsultationIndexes(db);
  const [result] = await db
    .collection(CONSULTATION_COLLECTION)
    .aggregate<{
      data: Array<Record<string, unknown>>;
      total: Array<{ count: number }>;
    }>(getHistoryPipelineForConsultations(patientId, page, limit, consultationIds))
    .toArray();

  return {
    data: result?.data ?? [],
    total: result?.total[0]?.count ?? 0,
    page,
    limit,
  };
}

function serializeConsultationShare(share?: ConsultationShareDocument | null) {
  return {
    consultationIds: Array.isArray(share?.sharedConsultationIds)
      ? share.sharedConsultationIds
          .filter((id): id is ObjectId => id instanceof ObjectId)
          .map(String)
      : [],
    shareMedicalProfile: share?.shareMedicalProfile === true,
  };
}

async function canReadSharedClinicalRecord(
  db: Awaited<ReturnType<typeof getMongoConnection>>["db"],
  actor: { id: string; role: UserRole },
  historicalAppointment: AppointmentForConsultation,
  consultationId: ObjectId,
  sharedForAppointmentId: ObjectId,
): Promise<boolean> {
  if (!ObjectId.isValid(actor.id) || !isConsultationStatusAvailable(historicalAppointment.status)) {
    return false;
  }

  const patientId = historicalAppointment.patientId;
  const targetAppointment = await db.collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION).findOne({
    _id: sharedForAppointmentId,
    patientId,
    doctorUserId: new ObjectId(actor.id),
    status: { $in: ["confirmed", "in_progress"] },
  });
  if (!targetAppointment) return false;

  await ensureConsultationShareIndexes(db);
  const share = await db.collection<ConsultationShareDocument>(CONSULTATION_SHARE_COLLECTION).findOne({
    patientId,
    appointmentId: targetAppointment._id,
  });
  return canReadSharedConsultation(actor, targetAppointment, consultationId, share);
}

// Clinical history is private; only the patient or a practitioner assigned to an active visit can read it.
router.get("/history", requireRole("user"), async (request, response, next) => {
  try {
    const parsed = consultationHistoryQuerySchema.safeParse(request.query);
    const patientId = request.authUser?.id;
    if (!parsed.success || !patientId || !ObjectId.isValid(patientId)) {
      response.status(400).json({ success: false, message: "Invalid consultation history request." });
      return;
    }

    const { db } = await getMongoConnection();
    const history = await getPatientHistory(
      db,
      new ObjectId(patientId),
      parsed.data.page,
      parsed.data.limit,
    );
    response.json({ success: true, ...history });
  } catch (error) {
    next(error);
  }
});

router.post(
  "/appointments/:appointmentId/meeting/start",
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const actor = request.authUser;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid meeting request." });
        return;
      }

      const { client, db } = await getMongoConnection();
      const appointment = await db
        .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
        .findOne({ _id: new ObjectId(appointmentId) });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (!canAccessAssignedConsultation(actor, appointment)) {
        response.status(403).json({ success: false, message: "Only the assigned doctor or operator can start this meeting." });
        return;
      }
      if (!canStartOnlineConsultationMeeting(actor, appointment)) {
        response.status(409).json({ success: false, message: "Online meetings require an online confirmed or in-progress appointment." });
        return;
      }

      const data = await startOnlineConsultationMeeting(client, db, appointment, getDailyApiKey());
      response.json({ success: true, data });
    } catch (error) {
      handleMeetingError(error, response, next);
    }
  },
);

router.post(
  "/appointments/:appointmentId/meeting/join",
  requireRole("user"),
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const actor = request.authUser;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid meeting request." });
        return;
      }

      const { db } = await getMongoConnection();
      const appointment = await db
        .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
        .findOne({ _id: new ObjectId(appointmentId) });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (
        actor.role !== "user" ||
        !(appointment.patientId instanceof ObjectId) ||
        !appointment.patientId.equals(new ObjectId(actor.id))
      ) {
        response.status(403).json({ success: false, message: "Only the owning patient can join this meeting." });
        return;
      }
      if (!canJoinOnlineConsultationMeeting(actor, appointment)) {
        response.status(409).json({ success: false, message: "Online meetings require an online confirmed or in-progress appointment." });
        return;
      }

      const data = await joinOnlineConsultationMeeting(db, appointment, getDailyApiKey());
      response.json({ success: true, data });
    } catch (error) {
      handleMeetingError(error, response, next);
    }
  },
);

/**
 * GET /api/consultations/appointments/:appointmentId/meeting/status
 * Waiting room readiness — owning patient বা assigned doctor দেখতে পারেন।
 * Room URL/token কখনো এখানে ফেরত দিই না; শুধু readiness অবস্থা।
 */
router.get(
  "/appointments/:appointmentId/meeting/status",
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const actor = request.authUser;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid meeting status request." });
        return;
      }

      const { db } = await getMongoConnection();
      const appointment = await db
        .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
        .findOne({ _id: new ObjectId(appointmentId) });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }

      // Ownership — owning patient অথবা assigned doctor/operator।
      const actorId = new ObjectId(actor.id);
      const isPatient =
        actor.role === "user" &&
        appointment.patientId instanceof ObjectId &&
        appointment.patientId.equals(actorId);
      const isAssigned =
        (actor.role === "doctor" || actor.role === "operator") &&
        appointment.doctorUserId instanceof ObjectId &&
        appointment.doctorUserId.equals(actorId);
      if (!isPatient && !isAssigned) {
        response.status(403).json({ success: false, message: "Access denied." });
        return;
      }

      const readiness = await getMeetingReadiness(db, appointment);
      response.json({
        success: true,
        data: {
          appointmentId,
          mode: appointment.mode,
          appointmentStatus: appointment.status,
          readiness,
          canJoin: readiness === "ready" && isPatient,
          canStart: isAssigned && appointment.status === "confirmed",
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

router.get("/appointments/:appointmentId/sharing", requireRole("user"), async (request, response, next) => {
  try {
    const appointmentId = request.params.appointmentId;
    const actor = request.authUser;
    const patientId = actor?.id;
    if (
      typeof appointmentId !== "string" ||
      !ObjectId.isValid(appointmentId) ||
      !patientId ||
      !ObjectId.isValid(patientId)
    ) {
      response.status(400).json({ success: false, message: "Invalid consultation sharing request." });
      return;
    }

    const { db } = await getMongoConnection();
    const appointmentObjectId = new ObjectId(appointmentId);
    const patientObjectId = new ObjectId(patientId);
    const appointment = await db.collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION).findOne({
      _id: appointmentObjectId,
      patientId: patientObjectId,
    });
    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    await ensureConsultationShareIndexes(db);
    const share = await db.collection<ConsultationShareDocument>(CONSULTATION_SHARE_COLLECTION).findOne({
      patientId: patientObjectId,
      appointmentId: appointmentObjectId,
    });
    response.json({ success: true, data: serializeConsultationShare(share) });
  } catch (error) {
    next(error);
  }
});

router.put("/appointments/:appointmentId/sharing", requireRole("user"), async (request, response, next) => {
  try {
    const appointmentId = request.params.appointmentId;
    const actor = request.authUser;
    const patientId = actor?.id;
    const parsed = consultationSharingSchema.safeParse(request.body);
    if (
      typeof appointmentId !== "string" ||
      !ObjectId.isValid(appointmentId) ||
      !patientId ||
      !ObjectId.isValid(patientId) ||
      actor?.role !== "user" ||
      !parsed.success
    ) {
      response.status(400).json({ success: false, message: "Invalid consultation sharing request." });
      return;
    }

    const appointmentObjectId = new ObjectId(appointmentId);
    const patientObjectId = new ObjectId(patientId);
    const { db } = await getMongoConnection();
    const appointment = await db.collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION).findOne({
      _id: appointmentObjectId,
      patientId: patientObjectId,
    });
    if (!appointment || !canManageConsultationSharing(actor, appointment)) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    const consultationIds = parsed.data.consultationIds.map((id) => new ObjectId(id));
    if (consultationIds.length > 0) {
      const selectedConsultations = await db
        .collection(CONSULTATION_COLLECTION)
        .find({ _id: { $in: consultationIds }, patientId: patientObjectId })
        .project({ appointmentId: 1 })
        .toArray();
      if (selectedConsultations.length !== consultationIds.length) {
        response.status(400).json({ success: false, message: "Selected consultation records are invalid." });
        return;
      }

      const historicalAppointmentIds = selectedConsultations.map((item) => item.appointmentId);
      if (
        historicalAppointmentIds.some((id) => !(id instanceof ObjectId)) ||
        new Set(historicalAppointmentIds.map(String)).size !== historicalAppointmentIds.length
      ) {
        response.status(400).json({ success: false, message: "Selected consultation records are invalid." });
        return;
      }

      const completedAppointmentCount = await db.collection(APPOINTMENT_COLLECTION).countDocuments({
        _id: { $in: historicalAppointmentIds },
        patientId: patientObjectId,
        status: "completed",
      });
      if (completedAppointmentCount !== historicalAppointmentIds.length) {
        response.status(400).json({ success: false, message: "Only completed consultation records can be shared." });
        return;
      }
    }

    const hasRequestedSharing = consultationIds.length > 0 || parsed.data.shareMedicalProfile;
    if (!isActiveConsultationShareStatus(appointment.status) && hasRequestedSharing) {
      response.status(409).json({ success: false, message: "Sharing is available only for confirmed or in-progress appointments." });
      return;
    }

    await ensureConsultationShareIndexes(db);
    const shares = db.collection(CONSULTATION_SHARE_COLLECTION);
    if (!hasRequestedSharing) {
      await shares.deleteOne({ patientId: patientObjectId, appointmentId: appointmentObjectId });
    } else {
      const now = new Date();
      await shares.updateOne(
        { patientId: patientObjectId, appointmentId: appointmentObjectId },
        {
          $set: {
            sharedConsultationIds: consultationIds,
            shareMedicalProfile: parsed.data.shareMedicalProfile,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true },
      );
    }

    response.json({
      success: true,
      data: {
        consultationIds: parsed.data.consultationIds,
        shareMedicalProfile: parsed.data.shareMedicalProfile,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.get(
  "/patients/:patientId/history",
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const patientId = request.params.patientId;
      const parsed = consultationHistoryQuerySchema.safeParse(request.query);
      const appointmentId = request.query.appointmentId;
      const actor = request.authUser;
      if (
        typeof patientId !== "string" ||
        !ObjectId.isValid(patientId) ||
        !parsed.success ||
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid consultation history request." });
        return;
      }

      const patientObjectId = new ObjectId(patientId);
      const doctorUserId = new ObjectId(actor.id);
      const { db } = await getMongoConnection();
      await ensureConsultationShareIndexes(db);
      const activeAppointment = await db.collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION).findOne(
        {
          _id: new ObjectId(appointmentId),
          patientId: patientObjectId,
          doctorUserId,
          status: { $in: ["confirmed", "in_progress"] },
        },
      );
      if (!activeAppointment) {
        response.status(403).json({ success: false, message: "No active assigned appointment for this patient." });
        return;
      }

      const share = await db.collection<ConsultationShareDocument>(CONSULTATION_SHARE_COLLECTION).findOne({
        patientId: patientObjectId,
        appointmentId: activeAppointment._id,
      });
      const sharedConsultationIds = Array.isArray(share?.sharedConsultationIds)
        ? share.sharedConsultationIds.filter((id): id is ObjectId => id instanceof ObjectId)
        : [];
      const canReadProfile = canReadSharedMedicalProfile(actor, activeAppointment, share);

      const history = await getPatientHistory(
        db,
        patientObjectId,
        parsed.data.page,
        parsed.data.limit,
        sharedConsultationIds,
      );
      let medicalProfile: ReturnType<typeof normalizePatientMedicalProfile> | null = null;
      if (canReadProfile) {
        const patient = await db.collection("user").findOne(
          { _id: patientObjectId },
          { projection: { medicalProfile: 1 } },
        );
        if (!patient) {
          response.status(404).json({ success: false, message: "Patient not found." });
          return;
        }
        medicalProfile = normalizePatientMedicalProfile(patient.medicalProfile);
      }
      response.json({
        success: true,
        medicalProfile,
        ...history,
      });
    } catch (error) {
      next(error);
    }
  },
);

router.get("/appointments/:appointmentId/notes", async (request, response, next) => {
  try {
    const appointmentId = request.params.appointmentId;
    if (typeof appointmentId !== "string" || !ObjectId.isValid(appointmentId)) {
      response.status(400).json({ success: false, message: "Invalid appointment ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureConsultationIndexes(db);
    const appointment = await db
      .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
      .findOne({ _id: new ObjectId(appointmentId) });
    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    const actor = request.authUser;
    const directAccess = Boolean(actor && canReadConsultation(actor, appointment));
    const sharedForAppointment = request.query.forAppointmentId;
    if (
      !directAccess &&
      (!actor ||
        (actor.role !== "doctor" && actor.role !== "operator") ||
        typeof sharedForAppointment !== "string" ||
        !ObjectId.isValid(sharedForAppointment))
    ) {
      response.status(actor ? 403 : 401).json({ success: false, message: "Access denied." });
      return;
    }

    const consultation = await db
      .collection(CONSULTATION_COLLECTION)
      .findOne({ appointmentId: new ObjectId(appointmentId), patientId: appointment.patientId });
    if (!consultation) {
      response.status(directAccess ? 404 : 403).json({ success: false, message: directAccess ? "Consultation notes not found." : "Access denied." });
      return;
    }
    if (
      !directAccess &&
      !(await canReadSharedClinicalRecord(
        db,
        actor!,
        appointment,
        consultation._id,
        new ObjectId(sharedForAppointment as string),
      ))
    ) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }
    if (!isConsultationStatusAvailable(appointment.status)) {
      response.status(409).json({ success: false, message: "Clinical notes are unavailable for this appointment status." });
      return;
    }

    const visitDate = formatDhakaDate(appointment.startAt);
    const symptoms = Array.isArray(consultation.symptoms)
      ? consultation.symptoms.map((symptom) => `- ${String(symptom)}`).join("\n")
      : "Not reported";
    const prescriptions = Array.isArray(consultation.prescriptions)
      ? consultation.prescriptions
          .map((prescription) => {
            if (typeof prescription !== "object" || prescription === null) return "";
            const item = prescription as Record<string, unknown>;
            return `- ${String(item.name ?? "")}: ${String(item.instructions ?? "")}`;
          })
          .filter(Boolean)
          .join("\n")
      : "None recorded";
    const note = [
      "ProCare Clinical Note",
      `Booking reference: ${String(appointment.bookingReference ?? "Not recorded")}`,
      `Consultation date (Asia/Dhaka): ${visitDate}`,
      `Doctor: ${String(appointment.doctorName ?? "Not recorded")}`,
      "",
      "Symptoms",
      symptoms || "Not reported",
      "",
      "Clinical notes",
      String(consultation.notes ?? ""),
      "",
      "Prescriptions",
      prescriptions || "None recorded",
      "",
    ].join("\n");

    response
      .status(200)
      .set({
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="ProCare-clinical-note-${appointmentId}.txt"`,
        "X-Content-Type-Options": "nosniff",
      })
      .send(note);
  } catch (error) {
    next(error);
  }
});

router.get("/appointments/:appointmentId", async (request, response, next) => {
  try {
    const appointmentId = request.params.appointmentId;
    if (typeof appointmentId !== "string" || !ObjectId.isValid(appointmentId)) {
      response.status(400).json({ success: false, message: "Invalid appointment ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureConsultationIndexes(db);

    const appointment = await db
      .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
      .findOne({ _id: new ObjectId(appointmentId) });
    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    const actor = request.authUser;
    const directAccess = Boolean(actor && canReadConsultation(actor, appointment));
    const sharedForAppointment = request.query.forAppointmentId;
    if (
      !directAccess &&
      (!actor ||
        (actor.role !== "doctor" && actor.role !== "operator") ||
        typeof sharedForAppointment !== "string" ||
        !ObjectId.isValid(sharedForAppointment))
    ) {
      response.status(actor ? 403 : 401).json({ success: false, message: "Access denied." });
      return;
    }

    const consultation = await db
      .collection(CONSULTATION_COLLECTION)
      .findOne({ appointmentId: new ObjectId(appointmentId), patientId: appointment.patientId });
    if (!consultation) {
      response.status(directAccess ? 404 : 403).json({ success: false, message: directAccess ? "Consultation not found." : "Access denied." });
      return;
    }
    if (
      !directAccess &&
      !(await canReadSharedClinicalRecord(
        db,
        actor!,
        appointment,
        consultation._id,
        new ObjectId(sharedForAppointment as string),
      ))
    ) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }
    if (!isConsultationStatusAvailable(appointment.status)) {
      response.status(409).json({ success: false, message: "Consultation is unavailable for this appointment status." });
      return;
    }

    response.json({ success: true, data: serializeConsultation(consultation) });
  } catch (error) {
    next(error);
  }
});

router.put(
  "/appointments/:appointmentId",
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const parsed = consultationInputSchema.safeParse(request.body);
      if (typeof appointmentId !== "string" || !ObjectId.isValid(appointmentId) || !parsed.success) {
        response.status(400).json({ success: false, message: "Invalid consultation request." });
        return;
      }

      const actor = request.authUser;
      if (!actor || !ObjectId.isValid(actor.id)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const appointmentObjectId = new ObjectId(appointmentId);
      const doctorUserId = new ObjectId(actor.id);
      const { client, db } = await getMongoConnection();
      await ensureConsultationIndexes(db);

      const appointments = db.collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION);
      const existingAppointment = await appointments.findOne({ _id: appointmentObjectId });
      if (!existingAppointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (!canWriteConsultation(actor, existingAppointment)) {
        response.status(403).json({ success: false, message: "Only the assigned doctor can edit this consultation." });
        return;
      }
      if (existingAppointment.status !== "in_progress") {
        response.status(409).json({ success: false, message: "Consultations can only be edited while in progress." });
        return;
      }

      // Finalized prescription silently overwrite করা যাবে না — amendment endpoint ব্যবহার করতে হবে।
      const existingConsultation = await db
        .collection<ConsultationDocument>(CONSULTATION_COLLECTION)
        .findOne({ appointmentId: appointmentObjectId }, { projection: { prescriptionStatus: 1 } });
      if (
        existingConsultation &&
        resolvePrescriptionStatus(existingConsultation, existingAppointment) === "finalized"
      ) {
        response.status(409).json({
          success: false,
          message: "Finalized prescriptions cannot be edited. Use amendment to record a correction.",
        });
        return;
      }

      // Follow-up date appointment-এর তারিখের আগে হতে পারবে না।
      const appointmentDate =
        typeof existingAppointment.localDate === "string" ? existingAppointment.localDate : undefined;
      if (!isFollowUpDateValid(parsed.data.followUpDate, appointmentDate)) {
        response.status(400).json({
          success: false,
          message: "Follow-up date cannot be before the consultation date.",
        });
        return;
      }

      const session = client.startSession();
      let savedConsultation: Record<string, unknown> | null = null;
      let statusConflict = false;
      try {
        await session.withTransaction(async () => {
          const currentAppointment = await appointments.findOne(
            { _id: appointmentObjectId, doctorUserId, status: "in_progress" },
            { session },
          );
          if (!currentAppointment) {
            statusConflict = true;
            throw new Error("Appointment status changed before consultation save.");
          }

          const now = new Date();
          const writeGuard = await appointments.updateOne(
            { _id: appointmentObjectId, doctorUserId, status: "in_progress" },
            { $set: { updatedAt: now } },
            { session },
          );
          if (writeGuard.matchedCount !== 1) {
            statusConflict = true;
            throw new Error("Appointment status changed before consultation save.");
          }

          savedConsultation = await db.collection(CONSULTATION_COLLECTION).findOneAndUpdate(
            { appointmentId: appointmentObjectId },
            {
              $set: {
                patientId: currentAppointment.patientId,
                doctorUserId,
                startAt: currentAppointment.startAt,
                ...parsed.data,
                prescriptionStatus: "draft",
                updatedAt: now,
              },
              $setOnInsert: { createdAt: now, amendments: [] },
            },
            { upsert: true, returnDocument: "after", session },
          );
        });
      } catch (error) {
        if (!statusConflict) throw error;
        response.status(409).json({ success: false, message: "Appointment status changed before consultation save." });
        return;
      } finally {
        await session.endSession();
      }

      if (!savedConsultation) {
        response.status(500).json({ success: false, message: "Could not save consultation." });
        return;
      }

      const savedConsultationId = (savedConsultation as { _id?: unknown } | null)?._id;
      if (
        parsed.data.prescriptions.length > 0 &&
        savedConsultationId instanceof ObjectId &&
        existingAppointment.patientId instanceof ObjectId
      ) {
        await persistNotificationsSafely(db, [
          prescriptionAvailableEvent({
            consultationId: savedConsultationId,
            patientId: existingAppointment.patientId,
          }),
        ]);
      }

      response.json({ success: true, data: serializeConsultation(savedConsultation) });
    } catch (error) {
      next(error);
    }
  },
);

// ─────────────────────────────────────────────────────────────
// Prescription finalization — শুধু assigned treating doctor, in-progress visit।
// Finalized হলে prescription immutable; সংশোধন amendment হিসেবে history রাখে।
// ─────────────────────────────────────────────────────────────
router.post(
  "/appointments/:appointmentId/finalize",
  requireRole("doctor"),
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const actor = request.authUser;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid finalize request." });
        return;
      }

      const appointmentObjectId = new ObjectId(appointmentId);
      const { db } = await getMongoConnection();
      await ensureConsultationIndexes(db);

      const appointment = await db
        .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
        .findOne({ _id: appointmentObjectId });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (!canAccessAssignedConsultation(actor, appointment)) {
        response.status(403).json({ success: false, message: "Only the assigned doctor can finalize this prescription." });
        return;
      }

      const consultation = await db
        .collection<ConsultationDocument>(CONSULTATION_COLLECTION)
        .findOne({ appointmentId: appointmentObjectId });
      if (!consultation) {
        response.status(404).json({ success: false, message: "Consultation not found." });
        return;
      }
      if (!canFinalizeConsultation(actor, appointment, consultation)) {
        response.status(409).json({
          success: false,
          message: "Only a draft prescription on an in-progress visit can be finalized.",
        });
        return;
      }

      const now = new Date();
      const updated = await db.collection(CONSULTATION_COLLECTION).findOneAndUpdate(
        { _id: consultation._id, prescriptionStatus: { $ne: "finalized" } },
        {
          $set: {
            prescriptionStatus: "finalized",
            finalizedAt: now,
            finalizedBy: new ObjectId(actor.id),
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
      if (!updated) {
        response.status(409).json({ success: false, message: "Prescription was already finalized." });
        return;
      }

      response.json({ success: true, data: serializeConsultation(updated) });
    } catch (error) {
      next(error);
    }
  },
);

// ─────────────────────────────────────────────────────────────
// Prescription amendment — finalized prescription সংশোধন, পুরোনো version history-তে থাকে।
// ─────────────────────────────────────────────────────────────
router.post(
  "/appointments/:appointmentId/amendments",
  requireRole("doctor"),
  async (request, response, next) => {
    try {
      const appointmentId = request.params.appointmentId;
      const parsed = consultationAmendmentSchema.safeParse(request.body);
      const actor = request.authUser;
      if (
        typeof appointmentId !== "string" ||
        !ObjectId.isValid(appointmentId) ||
        !parsed.success ||
        !actor ||
        !ObjectId.isValid(actor.id)
      ) {
        response.status(400).json({ success: false, message: "Invalid amendment request." });
        return;
      }

      const appointmentObjectId = new ObjectId(appointmentId);
      const { db } = await getMongoConnection();
      await ensureConsultationIndexes(db);

      const appointment = await db
        .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
        .findOne({ _id: appointmentObjectId });
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }
      if (!canAccessAssignedConsultation(actor, appointment)) {
        response.status(403).json({ success: false, message: "Only the assigned doctor can amend this prescription." });
        return;
      }

      const consultation = await db
        .collection<ConsultationDocument>(CONSULTATION_COLLECTION)
        .findOne({ appointmentId: appointmentObjectId });
      if (!consultation) {
        response.status(404).json({ success: false, message: "Consultation not found." });
        return;
      }
      if (!canAmendConsultation(actor, appointment, consultation)) {
        response.status(409).json({
          success: false,
          message: "Only a finalized prescription can be amended.",
        });
        return;
      }

      const appointmentDate =
        typeof appointment.localDate === "string" ? appointment.localDate : undefined;
      if (!isFollowUpDateValid(parsed.data.followUpDate, appointmentDate)) {
        response.status(400).json({
          success: false,
          message: "Follow-up date cannot be before the consultation date.",
        });
        return;
      }

      const now = new Date();
      const { reason, ...nextContent } = parsed.data;
      const previousVersion = {
        symptoms: consultation.symptoms,
        notes: consultation.notes,
        diagnosis: consultation.diagnosis ?? null,
        clinicalAdvice: consultation.clinicalAdvice ?? null,
        followUpDate: consultation.followUpDate ?? null,
        prescriptions: consultation.prescriptions,
        finalizedAt: consultation.finalizedAt ?? null,
      };

      const updated = await db.collection<ConsultationDocument>(CONSULTATION_COLLECTION).findOneAndUpdate(
        { _id: consultation._id, prescriptionStatus: "finalized" },
        {
          $set: { ...nextContent, updatedAt: now },
          $push: {
            amendments: {
              id: new ObjectId().toHexString(),
              reason,
              amendedBy: new ObjectId(actor.id),
              amendedAt: now,
              previous: previousVersion,
            },
          },
        },
        { returnDocument: "after" },
      );
      if (!updated) {
        response.status(409).json({ success: false, message: "Prescription is not finalized." });
        return;
      }

      response.json({ success: true, data: serializeConsultation(updated) });
    } catch (error) {
      next(error);
    }
  },
);

// ─────────────────────────────────────────────────────────────
// Prescription print data — patient (own) বা assigned doctor (completed/in-progress)।
// শুধু patient-visible field; private notes বা audit field নেই।
// ─────────────────────────────────────────────────────────────
router.get("/appointments/:appointmentId/prescription", async (request, response, next) => {
  try {
    const appointmentId = request.params.appointmentId;
    if (typeof appointmentId !== "string" || !ObjectId.isValid(appointmentId)) {
      response.status(400).json({ success: false, message: "Invalid appointment ID." });
      return;
    }

    const actor = request.authUser;
    if (!actor || !ObjectId.isValid(actor.id)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureConsultationIndexes(db);

    const appointment = await db
      .collection<AppointmentForConsultation>(APPOINTMENT_COLLECTION)
      .findOne({ _id: new ObjectId(appointmentId) });
    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    const isPatient = actor.role === "user" && appointment.patientId instanceof ObjectId && appointment.patientId.equals(new ObjectId(actor.id));
    const isAssignedDoctor = actor.role === "doctor" && canAccessAssignedConsultation(actor, appointment);
    if (!isPatient && !isAssignedDoctor) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }
    if (!isConsultationStatusAvailable(appointment.status)) {
      response.status(409).json({ success: false, message: "Prescription is unavailable for this appointment status." });
      return;
    }

    const consultation = await db
      .collection<ConsultationDocument>(CONSULTATION_COLLECTION)
      .findOne({ appointmentId: new ObjectId(appointmentId), patientId: appointment.patientId });
    if (!consultation) {
      response.status(404).json({ success: false, message: "Prescription not found." });
      return;
    }

    const status = resolvePrescriptionStatus(consultation, appointment);
    if (status !== "finalized") {
      response.status(409).json({ success: false, message: "Prescription is not finalized yet." });
      return;
    }

    // Doctor professional details — real persisted profile only (fabricated নয়)।
    const doctorProfile = await db
      .collection(DOCTOR_COLLECTION)
      .findOne(
        { userId: appointment.doctorUserId },
        { projection: { name: 1, specialty: 1, qualifications: 1, registrationNumber: 1, clinic: 1, city: 1 } },
      );
    const patient = await db
      .collection("user")
      .findOne({ _id: appointment.patientId }, { projection: { name: 1 } });

    response.json({
      success: true,
      data: {
        reference: prescriptionReference(appointment.bookingReference, appointmentId),
        appointmentId,
        bookingReference: appointment.bookingReference ?? null,
        consultationDate: appointment.startAt ?? null,
        mode: appointment.mode ?? null,
        facility: appointment.clinic ?? null,
        patientName: typeof patient?.name === "string" ? patient.name : "Patient",
        doctor: {
          name: typeof doctorProfile?.name === "string" ? doctorProfile.name : appointment.doctorName ?? "Doctor",
          specialty: typeof doctorProfile?.specialty === "string" ? doctorProfile.specialty : null,
          qualifications: typeof doctorProfile?.qualifications === "string" ? doctorProfile.qualifications : null,
          registrationNumber:
            typeof doctorProfile?.registrationNumber === "string" ? doctorProfile.registrationNumber : null,
          clinic: typeof doctorProfile?.clinic === "string" ? doctorProfile.clinic : appointment.clinic ?? null,
          city: typeof doctorProfile?.city === "string" ? doctorProfile.city : null,
        },
        diagnosis: consultation.diagnosis ?? null,
        clinicalAdvice: consultation.clinicalAdvice ?? null,
        followUpDate: consultation.followUpDate ?? null,
        prescriptions: Array.isArray(consultation.prescriptions) ? consultation.prescriptions : [],
        finalizedAt: consultation.finalizedAt ?? null,
        prescriptionStatus: status,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
