import crypto from "node:crypto";
import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

export const APPOINTMENT_COLLECTION = "appointments";
export const HOLD_DURATION_MS = 10 * 60 * 1000;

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
  })
  .strict();

export const cancelAppointmentSchema = z
  .object({
    reason: z.string().trim().min(2).max(300).optional(),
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
  "fee",
  "mode",
  "status",
  "attendance",
  "holdExpiresAt",
  "cancelledAt",
  "createdAt",
  "updatedAt",
] as const;

export function serializeAdminAppointment(doc: Record<string, unknown>) {
  const result: Record<string, unknown> = { id: String(doc._id) };
  for (const field of adminAppointmentFields) {
    if (Object.prototype.hasOwnProperty.call(doc, field)) result[field] = doc[field];
  }
  for (const field of ["patientId", "doctorId", "doctorUserId"] as const) {
    if (doc[field] !== undefined) result[field] = String(doc[field]);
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
