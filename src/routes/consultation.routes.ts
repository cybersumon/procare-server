import { Router } from "express";
import { ObjectId, type Document } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { APPOINTMENT_COLLECTION } from "../lib/appointments.js";
import {
  canReadConsultation,
  canWriteConsultation,
  CONSULTATION_COLLECTION,
  consultationInputSchema,
  ensureConsultationIndexes,
  isConsultationStatusAvailable,
} from "../lib/consultations.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
router.use(requireAuth);

interface AppointmentForConsultation extends Document {
  patientId: ObjectId;
  doctorUserId: ObjectId;
  status: string;
  updatedAt?: Date;
}

function serializeConsultation(doc: Record<string, unknown>) {
  return {
    id: String(doc._id),
    appointmentId: String(doc.appointmentId),
    symptoms: doc.symptoms,
    notes: doc.notes,
    prescriptions: doc.prescriptions,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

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
    if (!actor || !canReadConsultation(actor, appointment)) {
      response.status(actor ? 403 : 401).json({ success: false, message: "Access denied." });
      return;
    }

    if (!isConsultationStatusAvailable(appointment.status)) {
      response.status(409).json({ success: false, message: "Consultation is unavailable for this appointment status." });
      return;
    }

    const consultation = await db
      .collection(CONSULTATION_COLLECTION)
      .findOne({ appointmentId: new ObjectId(appointmentId) });
    if (!consultation) {
      response.status(404).json({ success: false, message: "Consultation not found." });
      return;
    }

    response.json({ success: true, data: serializeConsultation(consultation) });
  } catch (error) {
    next(error);
  }
});

router.put(
  "/appointments/:appointmentId",
  requireRole("doctor"),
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
                ...parsed.data,
                updatedAt: now,
              },
              $setOnInsert: { createdAt: now },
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

      response.json({ success: true, data: serializeConsultation(savedConsultation) });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
