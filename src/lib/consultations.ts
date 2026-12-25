import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

import type { UserRole } from "../types/express.js";

export const CONSULTATION_COLLECTION = "consultations";
export const CONSULTATION_SHARE_COLLECTION = "consultation_shares";

const objectIdStringSchema = z.string().trim().refine(ObjectId.isValid, "Invalid ObjectId.");

export const consultationSharingSchema = z
  .object({
    consultationIds: z.array(objectIdStringSchema).max(100).refine(
      (ids) => new Set(ids).size === ids.length,
      "Consultation IDs must be unique.",
    ),
    shareMedicalProfile: z.boolean(),
  })
  .strict();

export const PRESCRIPTION_STATUSES = ["draft", "finalized"] as const;
export type PrescriptionStatus = (typeof PRESCRIPTION_STATUSES)[number];

/** Follow-up date — YYYY-MM-DD; appointment-এর তারিখের আগে হতে পারবে না (route-এ যাচাই)। */
export const followUpDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Follow-up date must be YYYY-MM-DD.")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)), "Invalid follow-up date.");

/**
 * Structured prescription item। পুরোনো `{ name, instructions }` record-এর সাথে
 * backward compatible — নতুন field গুলো optional।
 */
export const prescriptionItemSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    strength: z.string().trim().max(100).optional(),
    dosage: z.string().trim().max(100).optional(),
    frequency: z.string().trim().max(100).optional(),
    duration: z.string().trim().max(100).optional(),
    route: z.string().trim().max(100).optional(),
    instructions: z.string().trim().max(1_000).optional(),
  })
  .strict();

export const consultationInputSchema = z
  .object({
    symptoms: z.array(z.string().trim().min(1).max(500)).max(30),
    notes: z.string().trim().min(1).max(10_000),
    /** Doctor-only private notes — patient-facing API-তে কখনো যায় না। */
    privateNotes: z.string().trim().max(10_000).optional(),
    diagnosis: z.string().trim().max(2_000).optional(),
    clinicalAdvice: z.string().trim().max(5_000).optional(),
    followUpDate: followUpDateSchema.optional(),
    prescriptions: z.array(prescriptionItemSchema).max(30),
  })
  .strict();

/** Finalized prescription সংশোধনের amendment — কারণ ও নতুন content একসাথে। */
export const consultationAmendmentSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
    symptoms: z.array(z.string().trim().min(1).max(500)).max(30),
    notes: z.string().trim().min(1).max(10_000),
    privateNotes: z.string().trim().max(10_000).optional(),
    diagnosis: z.string().trim().max(2_000).optional(),
    clinicalAdvice: z.string().trim().max(5_000).optional(),
    followUpDate: followUpDateSchema.optional(),
    prescriptions: z.array(prescriptionItemSchema).max(30),
  })
  .strict();

export const consultationHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type ConsultationInput = z.infer<typeof consultationInputSchema>;
export type ConsultationSharingInput = z.infer<typeof consultationSharingSchema>;
export interface ConsultationShare {
  patientId: unknown;
  appointmentId: unknown;
  sharedConsultationIds?: unknown;
  shareMedicalProfile?: unknown;
}

export function isActiveConsultationShareStatus(status: unknown): boolean {
  return status === "confirmed" || status === "in_progress";
}

export function canStartOnlineConsultationMeeting(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown; mode: unknown; status: unknown },
): boolean {
  return (
    appointment.mode === "online" &&
    isActiveConsultationShareStatus(appointment.status) &&
    canAccessAssignedConsultation(actor, appointment)
  );
}

export function canJoinOnlineConsultationMeeting(
  actor: { id: string; role: UserRole },
  appointment: { patientId: unknown; mode: unknown; status: unknown },
): boolean {
  return (
    actor.role === "user" &&
    ObjectId.isValid(actor.id) &&
    appointment.mode === "online" &&
    isActiveConsultationShareStatus(appointment.status) &&
    appointment.patientId instanceof ObjectId &&
    appointment.patientId.equals(new ObjectId(actor.id))
  );
}

export function canAccessAssignedConsultation(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown },
): boolean {
  return (
    (actor.role === "doctor" || actor.role === "operator") &&
    ObjectId.isValid(actor.id) &&
    appointment.doctorUserId instanceof ObjectId &&
    appointment.doctorUserId.equals(new ObjectId(actor.id))
  );
}

export function isConsultationStatusAvailable(status: unknown): boolean {
  return status === "in_progress" || status === "completed";
}

export function canReadConsultation(
  actor: { id: string; role: UserRole },
  appointment: { patientId: unknown; doctorUserId: unknown; status?: unknown },
): boolean {
  if (!ObjectId.isValid(actor.id) || actor.role === "admin") {
    return false;
  }

  const actorId = new ObjectId(actor.id);
  const isPatient = appointment.patientId instanceof ObjectId && appointment.patientId.equals(actorId);
  const isAssignedPractitioner = canAccessAssignedConsultation(actor, appointment);

  return isPatient || (isAssignedPractitioner && appointment.status === "in_progress");
}

export function canManageConsultationSharing(
  actor: { id: string; role: UserRole },
  appointment: { patientId: unknown },
): boolean {
  return (
    actor.role === "user" &&
    ObjectId.isValid(actor.id) &&
    appointment.patientId instanceof ObjectId &&
    appointment.patientId.equals(new ObjectId(actor.id))
  );
}

export function canReadSharedConsultation(
  actor: { id: string; role: UserRole },
  appointment: { _id: unknown; patientId: unknown; doctorUserId: unknown; status: unknown },
  consultationId: ObjectId,
  share?: ConsultationShare | null,
): boolean {
  return (
    isActiveConsultationShareStatus(appointment.status) &&
    canAccessAssignedConsultation(actor, appointment) &&
    appointment._id instanceof ObjectId &&
    appointment.patientId instanceof ObjectId &&
    share?.patientId instanceof ObjectId &&
    share.patientId.equals(appointment.patientId) &&
    share.appointmentId instanceof ObjectId &&
    share.appointmentId.equals(appointment._id) &&
    Array.isArray(share.sharedConsultationIds) &&
    share.sharedConsultationIds.some(
      (sharedId) => sharedId instanceof ObjectId && sharedId.equals(consultationId),
    )
  );
}

export function canReadSharedMedicalProfile(
  actor: { id: string; role: UserRole },
  appointment: { _id: unknown; patientId: unknown; doctorUserId: unknown; status: unknown },
  share?: ConsultationShare | null,
): boolean {
  return (
    isActiveConsultationShareStatus(appointment.status) &&
    canAccessAssignedConsultation(actor, appointment) &&
    appointment._id instanceof ObjectId &&
    appointment.patientId instanceof ObjectId &&
    share?.patientId instanceof ObjectId &&
    share.patientId.equals(appointment.patientId) &&
    share.appointmentId instanceof ObjectId &&
    share.appointmentId.equals(appointment._id) &&
    share.shareMedicalProfile === true
  );
}

export function canWriteConsultation(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown },
): boolean {
  return canAccessAssignedConsultation(actor, appointment);
}

/**
 * Legacy record-এ prescriptionStatus না থাকলে: completed appointment → finalized,
 * নাহলে draft। নতুন record-এ explicit field থাকে।
 */
export function resolvePrescriptionStatus(
  consultation: { prescriptionStatus?: unknown } | null | undefined,
  appointment: { status?: unknown },
): PrescriptionStatus {
  if (consultation?.prescriptionStatus === "finalized") return "finalized";
  if (consultation?.prescriptionStatus === "draft") return "draft";
  return appointment?.status === "completed" ? "finalized" : "draft";
}

/** শুধু assigned treating doctor, in-progress visit ও draft prescription finalize করতে পারে। */
export function canFinalizeConsultation(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown; status: unknown },
  consultation: { prescriptionStatus?: unknown } | null | undefined,
): boolean {
  return (
    actor.role === "doctor" &&
    canAccessAssignedConsultation(actor, appointment) &&
    appointment.status === "in_progress" &&
    Boolean(consultation) &&
    resolvePrescriptionStatus(consultation, appointment) === "draft"
  );
}

/** Finalized prescription সংশোধন (amendment) — শুধু assigned treating doctor। */
export function canAmendConsultation(
  actor: { id: string; role: UserRole },
  appointment: { doctorUserId: unknown; status: unknown },
  consultation: { prescriptionStatus?: unknown } | null | undefined,
): boolean {
  return (
    actor.role === "doctor" &&
    canAccessAssignedConsultation(actor, appointment) &&
    (appointment.status === "in_progress" || appointment.status === "completed") &&
    Boolean(consultation) &&
    resolvePrescriptionStatus(consultation, appointment) === "finalized"
  );
}

/** Follow-up date consultation-এর তারিখের আগে হতে পারবে না। */
export function isFollowUpDateValid(
  followUpDate: string | undefined,
  consultationDate: string | undefined,
): boolean {
  if (!followUpDate) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(followUpDate)) return false;
  if (!consultationDate) return true;
  return followUpDate >= consultationDate;
}

let consultationIndexesPromise: Promise<void> | undefined;

export function ensureConsultationIndexes(db: Db): Promise<void> {
  consultationIndexesPromise ??= db
    .collection(CONSULTATION_COLLECTION)
    .createIndex({ appointmentId: 1 }, { unique: true })
    .then(() =>
      db.collection(CONSULTATION_COLLECTION).createIndex({ patientId: 1, startAt: -1, _id: -1 }),
    )
    .then(() => undefined)
    .catch((error: unknown) => {
      consultationIndexesPromise = undefined;
      throw error;
    });

  return consultationIndexesPromise;
}

let consultationShareIndexesPromise: Promise<void> | undefined;

export function ensureConsultationShareIndexes(db: Db): Promise<void> {
  consultationShareIndexesPromise ??= db
    .collection(CONSULTATION_SHARE_COLLECTION)
    .createIndex({ patientId: 1, appointmentId: 1 }, { unique: true })
    .then(() => undefined)
    .catch((error: unknown) => {
      consultationShareIndexesPromise = undefined;
      throw error;
    });

  return consultationShareIndexesPromise;
}
