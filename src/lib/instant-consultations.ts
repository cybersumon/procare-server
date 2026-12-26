import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

export const INSTANT_CONSULTATION_COLLECTION = "instant_consultations";

/** একটি instant request কতক্ষণ doctor-এর জন্য অপেক্ষা করবে। */
export const INSTANT_REQUEST_TTL_MS = 5 * 60 * 1000;

/** Doctor একসাথে কতগুলো instant request সক্রিয় রাখতে পারবেন (capacity)। */
export const MAX_INSTANT_CAPACITY = 5;
export const DEFAULT_INSTANT_CAPACITY = 1;

export type InstantRequestStatus =
  | "pending"
  | "accepted"
  | "rejected"
  | "cancelled"
  | "expired"
  | "completed";

export const INSTANT_REQUEST_STATUSES: readonly InstantRequestStatus[] = [
  "pending",
  "accepted",
  "rejected",
  "cancelled",
  "expired",
  "completed",
] as const;

/** Doctor-এর instant consultation সেটিংস — doctor নিজেই নিয়ন্ত্রণ করেন। */
export const instantAvailabilitySchema = z
  .object({
    enabled: z.boolean(),
    capacity: z.coerce.number().int().min(1).max(MAX_INSTANT_CAPACITY).optional(),
  })
  .strict();

export const instantRequestCreateSchema = z
  .object({
    doctorId: z.string().trim().refine(ObjectId.isValid, "Invalid doctorId."),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

export const instantRequestDecisionSchema = z
  .object({
    action: z.enum(["accept", "reject"]),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const instantRequestCancelSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

/**
 * অনুমোদিত status transition তালিকা।
 * pending → accepted | rejected | cancelled | expired
 * accepted → completed | cancelled
 * বাকি সব transition অবৈধ (409)।
 */
const ALLOWED_TRANSITIONS: Record<InstantRequestStatus, readonly InstantRequestStatus[]> = {
  pending: ["accepted", "rejected", "cancelled", "expired"],
  accepted: ["completed", "cancelled"],
  rejected: [],
  cancelled: [],
  expired: [],
  completed: [],
};

export function canTransitionInstantRequest(
  from: unknown,
  to: InstantRequestStatus,
): boolean {
  if (typeof from !== "string") return false;
  const allowed = ALLOWED_TRANSITIONS[from as InstantRequestStatus];
  return Array.isArray(allowed) && allowed.includes(to);
}

/**
 * Doctor instant consultation চালু করতে পারবেন কি না।
 * কেবল approved + verifiedBadge + active account — অনুমান নয়।
 */
export function isDoctorInstantEligible(doctor: {
  verificationStatus?: unknown;
  verifiedBadge?: unknown;
  accountStatus?: unknown;
}): boolean {
  const status = doctor.accountStatus;
  const accountActive = status === "active" || status === undefined;
  return (
    doctor.verificationStatus === "approved" &&
    doctor.verifiedBadge === true &&
    accountActive
  );
}

/**
 * Doctor এখন সত্যিই instant request নিচ্ছেন কি না।
 * enabled + eligible + capacity-তে জায়গা আছে — তিনটাই দরকার।
 * "Available Now" কেবল তখনই দেখানো উচিত।
 */
export function isDoctorAcceptingInstant(doctor: {
  verificationStatus?: unknown;
  verifiedBadge?: unknown;
  accountStatus?: unknown;
  instantConsultation?: { enabled?: unknown; capacity?: unknown } | null;
}, activeAcceptedCount: number): boolean {
  if (!isDoctorInstantEligible(doctor)) return false;
  const settings = doctor.instantConsultation;
  if (!settings || settings.enabled !== true) return false;
  const capacity =
    typeof settings.capacity === "number" && Number.isInteger(settings.capacity)
      ? settings.capacity
      : DEFAULT_INSTANT_CAPACITY;
  return activeAcceptedCount < capacity;
}

/** Request মেয়াদোত্তীর্ণ কি না — expiresAt অতীত হলে true। */
export function isInstantRequestExpired(
  request: { status?: unknown; expiresAt?: unknown },
  now = new Date(),
): boolean {
  if (request.status !== "pending") return false;
  const expiresAt =
    request.expiresAt instanceof Date
      ? request.expiresAt
      : new Date(String(request.expiresAt));
  if (Number.isNaN(expiresAt.getTime())) return true;
  return expiresAt.getTime() <= now.getTime();
}

/**
 * Queue position — একই doctor-এর pending request-গুলো createdAt অনুযায়ী সাজিয়ে
 * এই request-এর অবস্থান (1-based)। শুধু প্রকৃত pending request গণনা করি;
 * কোনো অনুমানিত অপেক্ষার সময় দেখাই না।
 */
export function computeQueuePosition(
  pendingRequests: Array<{ _id?: unknown; createdAt?: unknown }>,
  requestId: string,
): number | null {
  const sorted = [...pendingRequests].sort((a, b) => {
    const aTime = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(String(a.createdAt)).getTime();
    const bTime = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(String(b.createdAt)).getTime();
    if (aTime !== bTime) return aTime - bTime;
    return String(a._id).localeCompare(String(b._id));
  });
  const index = sorted.findIndex((item) => String(item._id) === requestId);
  return index === -1 ? null : index + 1;
}

export function generateInstantReference(): string {
  // crypto.randomBytes ব্যবহার না করে ObjectId-এর entropy ব্যবহার করি — dependency কম।
  return `PRC-INS-${new ObjectId().toHexString().slice(-8).toUpperCase()}`;
}

/**
 * Instant consultation accept হলে একটি pending appointment তৈরি করি,
 * যাতে patient বিদ্যমান payment flow (SSLCommerz) দিয়ে fee পরিশোধ করতে পারেন।
 * Fee কখনো client থেকে নেওয়া হয় না — doctor-এর প্রকৃত consultationFee ব্যবহার করি।
 * Hold window 10 মিনিট (সাধারণ booking-এর মতোই)।
 */
export const INSTANT_APPOINTMENT_HOLD_MS = 10 * 60 * 1000;

export function buildInstantAppointmentDocument(input: {
  appointmentId: ObjectId;
  bookingReference: string;
  patientId: ObjectId;
  doctorId: ObjectId;
  doctorUserId: ObjectId;
  doctorName: string;
  clinic: string;
  fee: number;
  reason: string;
  instantRequestId: ObjectId;
  now: Date;
}): Record<string, unknown> {
  const startAt = input.now;
  const endAt = new Date(input.now.getTime() + 30 * 60 * 1000);
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(input.now);
  const start = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(input.now);
  const end = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(endAt);

  return {
    _id: input.appointmentId,
    bookingReference: input.bookingReference,
    patientId: input.patientId,
    doctorId: input.doctorId,
    doctorUserId: input.doctorUserId,
    // Instant consultation-এ কোনো slot নেই — slotId synthetic, যাতে payment flow কাজ করে।
    slotId: `instant:${input.instantRequestId.toHexString()}`,
    facilityId: null,
    localDate,
    start,
    end,
    startAt,
    endAt,
    doctorName: input.doctorName,
    clinic: input.clinic,
    fee: input.fee,
    mode: "online",
    reason: input.reason,
    status: "pending",
    attendance: "pending",
    holdExpiresAt: new Date(input.now.getTime() + INSTANT_APPOINTMENT_HOLD_MS),
    cancelledAt: null,
    cancellationReason: null,
    lifecycleVersion: 0,
    rescheduleCount: 0,
    rescheduleHistory: [],
    followUpOf: null,
    // Instant request-এর সাথে linkage — audit ও ownership-এর জন্য।
    instantRequestId: input.instantRequestId,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

let instantIndexesPromise: Promise<void> | undefined;

export function ensureInstantConsultationIndexes(db: Db): Promise<void> {
  instantIndexesPromise ??= Promise.all([
    db
      .collection(INSTANT_CONSULTATION_COLLECTION)
      .createIndex({ reference: 1 }, { unique: true }),
    db
      .collection(INSTANT_CONSULTATION_COLLECTION)
      .createIndex({ doctorId: 1, status: 1, createdAt: 1 }),
    db
      .collection(INSTANT_CONSULTATION_COLLECTION)
      .createIndex({ patientId: 1, status: 1, createdAt: -1 }),
    // Duplicate protection: একজন patient একই doctor-এ একটির বেশি pending request রাখতে পারবেন না।
    db.collection(INSTANT_CONSULTATION_COLLECTION).createIndex(
      { patientId: 1, doctorId: 1 },
      {
        unique: true,
        partialFilterExpression: { status: "pending" },
        name: "one_pending_instant_request_per_patient_doctor",
      },
    ),
    db.collection(INSTANT_CONSULTATION_COLLECTION).createIndex({ status: 1, expiresAt: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      instantIndexesPromise = undefined;
      throw error;
    });

  return instantIndexesPromise;
}

export interface InstantConsultationDocument extends Document {
  _id: ObjectId;
  reference: string;
  patientId: ObjectId;
  doctorId: ObjectId;
  doctorUserId: ObjectId;
  patientName: string;
  doctorName: string;
  clinic: string;
  fee: number;
  mode: "online";
  reason: string;
  status: InstantRequestStatus;
  expiresAt: Date;
  acceptedAt?: Date;
  rejectedAt?: Date;
  cancelledAt?: Date;
  completedAt?: Date;
  decisionNote?: string;
  cancellationReason?: string;
  appointmentId?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SERIALIZED_FIELDS = [
  "reference",
  "doctorId",
  "doctorUserId",
  "doctorName",
  "clinic",
  "fee",
  "mode",
  "reason",
  "status",
  "expiresAt",
  "acceptedAt",
  "rejectedAt",
  "cancelledAt",
  "completedAt",
  "decisionNote",
  "cancellationReason",
  "appointmentId",
  "createdAt",
  "updatedAt",
] as const;

/**
 * Instant request serialize — patient identity কখনো অন্যের কাছে যায় না।
 * `includePatient` শুধু owning patient ও assigned doctor-এর জন্য true।
 */
export function serializeInstantRequest(
  doc: Record<string, unknown>,
  options: { includePatient?: boolean } = {},
) {
  const result: Record<string, unknown> = { id: String(doc._id) };
  for (const field of SERIALIZED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(doc, field)) result[field] = doc[field];
  }
  for (const field of ["doctorId", "doctorUserId", "appointmentId"] as const) {
    if (doc[field] !== undefined && doc[field] !== null) result[field] = String(doc[field]);
  }
  if (options.includePatient) {
    result.patientId = String(doc.patientId);
    result.patientName = doc.patientName;
  }
  return result;
}
