import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

import type { UserRole } from "../types/express.js";

export const CONSULTATION_COLLECTION = "consultations";

export const consultationInputSchema = z
  .object({
    symptoms: z.array(z.string().trim().min(1).max(500)).max(30),
    notes: z.string().trim().min(1).max(10_000),
    prescriptions: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(200),
            instructions: z.string().trim().min(1).max(1_000),
          })
          .strict(),
      )
      .max(30),
  })
  .strict();

export type ConsultationInput = z.infer<typeof consultationInputSchema>;

export function isConsultationStatusAvailable(status: unknown): boolean {
  return status === "in_progress" || status === "completed";
}

export function canReadConsultation(
  actor: { id: string; role: UserRole },
  appointment: { patientId: unknown; doctorUserId: unknown },
): boolean {
  if (!ObjectId.isValid(actor.id) || actor.role === "admin") {
    return false;
  }

  const actorId = new ObjectId(actor.id);
  const isPatient = appointment.patientId instanceof ObjectId && appointment.patientId.equals(actorId);
  const isAssignedDoctor =
    actor.role === "doctor" &&
    appointment.doctorUserId instanceof ObjectId &&
    appointment.doctorUserId.equals(actorId);

  return isPatient || isAssignedDoctor;
}

export function canWriteConsultation(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown },
): boolean {
  return (
    actor.role === "doctor" &&
    ObjectId.isValid(actor.id) &&
    appointment.doctorUserId instanceof ObjectId &&
    appointment.doctorUserId.equals(new ObjectId(actor.id))
  );
}

let consultationIndexesPromise: Promise<void> | undefined;

export function ensureConsultationIndexes(db: Db): Promise<void> {
  consultationIndexesPromise ??= db
    .collection(CONSULTATION_COLLECTION)
    .createIndex({ appointmentId: 1 }, { unique: true })
    .then(() => undefined)
    .catch((error: unknown) => {
      consultationIndexesPromise = undefined;
      throw error;
    });

  return consultationIndexesPromise;
}
