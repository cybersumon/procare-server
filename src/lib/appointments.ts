import crypto from "node:crypto";
import type { ClientSession, Db, Document } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

export const APPOINTMENT_COLLECTION = "appointments";
export const HOLD_DURATION_MS = 10 * 60 * 1000;
export const RESCHEDULE_MIN_NOTICE_MS = 2 * 60 * 60 * 1000;
export const MAX_APPOINTMENT_RESCHEDULES = 2;

export type AppointmentStatus =
  | "pending"
  | "confirmed"
  | "in_progress"
  | "completed"
  | "cancelled";

export const createAppointmentSchema = z
  .object({
    doctorId: z.string().trim().refine(ObjectId.isValid, "Invalid doctorId."),
    slotId: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(3).max(500),
    // Optional facility context — দিলে slot-এর facilityId-এর সাথে মিলতে হবে।
    facilityId: z.string().trim().refine(ObjectId.isValid, "Invalid facilityId.").optional(),
    // Follow-up booking — মূল completed appointment-এর reference (ঐচ্ছিক)।
    followUpOf: z.string().trim().refine(ObjectId.isValid, "Invalid followUpOf.").optional(),
  })
  .strict();

export const cancelAppointmentSchema = z
  .object({
    reason: z.string().trim().min(2).max(300).optional(),
  })
  .strict();

export const rescheduleAppointmentSchema = z
  .object({
    slotId: z.string().trim().min(1).max(120),
  })
  .strict();

export const doctorAppointmentStatusSchema = z
  .object({
    status: z.enum(["in_progress", "completed"]),
    attendance: z.enum(["present", "absent"]).optional(),
  })
  .strict();

export const appointmentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["pending", "confirmed", "in_progress", "completed", "cancelled"]).optional(),
});

const adminAppointmentFields = [
  "bookingReference",
  "patientId",
  "doctorId",
  "doctorUserId",
  "slotId",
  "localDate",
  "start",
  "end",
  "startAt",
  "endAt",
  "doctorName",
  "clinic",
  "facilityId",
  "fee",
  "mode",
  "status",
  "attendance",
  "holdExpiresAt",
  "cancelledAt",
  "followUpOf",
  "createdAt",
  "updatedAt",
] as const;

export function serializeAdminAppointment(doc: Record<string, unknown>) {
  const result: Record<string, unknown> = { id: String(doc._id) };
  for (const field of adminAppointmentFields) {
    if (Object.prototype.hasOwnProperty.call(doc, field)) result[field] = doc[field];
  }
  for (const field of ["patientId", "doctorId", "doctorUserId", "facilityId", "followUpOf"] as const) {
    if (doc[field] !== undefined && doc[field] !== null) result[field] = String(doc[field]);
  }
  return result;
}

// কেবল assigned doctor-ই confirmed -> in_progress -> completed ধাপে এগোতে পারবেন; pending -> confirmed কেবল payment-এ হবে।
export function canDoctorTransitionStatus(
  currentStatus: unknown,
  nextStatus: "in_progress" | "completed",
): boolean {
  if (currentStatus === "confirmed" && nextStatus === "in_progress") return true;
  if (currentStatus === "in_progress" && nextStatus === "completed") return true;
  return false;
}

/**
 * একটি appointment-এ actor-এর access আছে কি না।
 * Patient কেবল নিজের appointment, doctor কেবল assigned appointment, admin সব দেখতে পারেন।
 * ObjectId ও string দুটো রূপই সমর্থন করি (DB record বনাম JWT subject)।
 */
export function canAccessAppointment(
  actor: { id: string; role: string },
  appointment: { patientId: unknown; doctorUserId: unknown },
): boolean {
  if (actor.role === "admin") return true;
  if (!ObjectId.isValid(actor.id)) return false;
  const actorId = new ObjectId(actor.id);
  const matches = (value: unknown): boolean =>
    value instanceof ObjectId ? value.equals(actorId) : String(value) === actor.id;
  if (actor.role === "user") return matches(appointment.patientId);
  if (actor.role === "doctor" || actor.role === "operator") {
    return matches(appointment.doctorUserId);
  }
  return false;
}

/**
 * কেবল owning patient-ই নিজের appointment cancel করতে পারেন।
 * Doctor/operator/admin এই predicate-এ অনুমোদিত নন।
 */
export function canPatientCancelAppointment(
  actor: { id: string; role: string },
  appointment: { patientId: unknown; status: unknown },
): boolean {
  if (actor.role !== "user" || !ObjectId.isValid(actor.id)) return false;
  if (appointment.status !== "pending") return false;
  const patientId = appointment.patientId;
  return patientId instanceof ObjectId
    ? patientId.equals(new ObjectId(actor.id))
    : String(patientId) === actor.id;
}

export function generateBookingReference(): string {
  return `PRC-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

let appointmentIndexesPromise: Promise<void> | undefined;

export function ensureAppointmentIndexes(db: Db): Promise<void> {
  appointmentIndexesPromise ??= Promise.all([
    db.collection(APPOINTMENT_COLLECTION).createIndex({ bookingReference: 1 }, { unique: true }),
    db.collection(APPOINTMENT_COLLECTION).createIndex({ patientId: 1, _id: -1 }),
    db.collection(APPOINTMENT_COLLECTION).createIndex({ doctorId: 1, startAt: 1, _id: 1 }),
    db.collection(APPOINTMENT_COLLECTION).createIndex({ doctorUserId: 1, startAt: 1, _id: 1 }),
    db.collection(APPOINTMENT_COLLECTION).createIndex({ status: 1, holdExpiresAt: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      appointmentIndexesPromise = undefined;
      throw error;
    });

  return appointmentIndexesPromise;
}

// Payment, meeting provisioning ও reschedule একই appointment document-এ লিখে race serialize করে।
export async function acquireAppointmentLifecycleGuard(
  db: Db,
  session: ClientSession,
  filter: Document,
  now: Date,
): Promise<boolean> {
  const result = await db.collection(APPOINTMENT_COLLECTION).updateOne(
    filter,
    {
      $inc: { lifecycleVersion: 1 },
      $set: { updatedAt: now },
    },
    { session },
  );
  return result.matchedCount === 1;
}
