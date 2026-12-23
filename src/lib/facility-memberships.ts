import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

import { isEmailVerified, isActiveAccountStatus } from "./auth.js";
import { DOCTOR_COLLECTION } from "./doctor-verification.js";
import { FACILITY_COLLECTION, type FacilityDocument } from "./facilities.js";

export const FACILITY_MEMBERSHIP_COLLECTION = "facility_memberships";

// ───────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────

export type MembershipType = "operator" | "doctor";
export type MembershipStatus = "pending" | "active" | "rejected" | "revoked";

export interface FacilityMembershipDocument extends Document {
  _id: ObjectId;
  facilityId: ObjectId;
  userId: ObjectId;
  membershipType: MembershipType;
  status: MembershipStatus;
  requestedAt?: Date;
  approvedAt?: Date;
  approvedBy?: ObjectId;
  revokedAt?: Date;
  revokedBy?: ObjectId;
  createdBy: ObjectId;
  updatedBy: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

// ───────────────────────────────────────────────
// Permitted status transitions
// ───────────────────────────────────────────────

/**
 * Explicit permitted transitions — অন্য যেকোনো পরিবর্তন প্রত্যাখ্যান।
 * pending → active | rejected | revoked
 * active  → revoked
 * Reactivation (revoked/rejected → pending) এই task-এ নেই; আলাদা approval দরকার।
 */
const PERMITTED_TRANSITIONS: Readonly<
  Partial<Record<MembershipStatus, ReadonlyArray<MembershipStatus>>>
> = {
  pending: ["active", "rejected", "revoked"],
  active: ["revoked"],
};

export function canTransitionMembershipStatus(
  current: MembershipStatus,
  next: MembershipStatus,
): boolean {
  return PERMITTED_TRANSITIONS[current]?.includes(next) ?? false;
}

// ───────────────────────────────────────────────
// Zod schemas
// ───────────────────────────────────────────────

/**
 * Membership তৈরির সময় client input যাচাই করে।
 * status, audit fields ও timestamps server-side — client পাঠাতে পারবে না।
 */
export const createMembershipSchema = z
  .object({
    facilityId: z.string().trim().refine((v) => ObjectId.isValid(v), {
      message: "facilityId must be a valid ObjectId.",
    }),
    userId: z.string().trim().refine((v) => ObjectId.isValid(v), {
      message: "userId must be a valid ObjectId.",
    }),
    membershipType: z.enum(["operator", "doctor"]),
  })
  .strict();

/** Status transition — শুধু next status, strict। */
export const membershipTransitionSchema = z
  .object({ status: z.enum(["active", "rejected", "revoked"]) })
  .strict();

/** Membership list query। */
export const membershipListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["pending", "active", "rejected", "revoked"]).optional(),
  membershipType: z.enum(["operator", "doctor"]).optional(),
});

// ───────────────────────────────────────────────
// Serializer
// ───────────────────────────────────────────────

export function serializeMembership(doc: FacilityMembershipDocument) {
  return {
    id: String(doc._id),
    facilityId: String(doc.facilityId),
    userId: String(doc.userId),
    membershipType: doc.membershipType,
    status: doc.status,
    requestedAt: doc.requestedAt ?? null,
    approvedAt: doc.approvedAt ?? null,
    approvedBy: doc.approvedBy ? String(doc.approvedBy) : null,
    revokedAt: doc.revokedAt ?? null,
    revokedBy: doc.revokedBy ? String(doc.revokedBy) : null,
    createdBy: String(doc.createdBy),
    updatedBy: String(doc.updatedBy),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ───────────────────────────────────────────────
// Eligibility checks
// ───────────────────────────────────────────────

export interface UserEligibilityRecord {
  _id: ObjectId;
  role: string;
  accountStatus?: string;
  emailVerified?: boolean;
}

/**
 * Operator membership eligibility:
 * - global role === "operator"
 * - active account
 * - verified email
 * Client-supplied role বিশ্বাস করা হয় না — DB record থেকে যাচাই।
 */
export function isEligibleOperator(user: UserEligibilityRecord): boolean {
  return (
    user.role === "operator" &&
    isActiveAccountStatus(user) &&
    isEmailVerified(user)
  );
}

/**
 * Doctor membership eligibility:
 * - global role === "doctor"
 * - active account
 * - verified email
 * Doctor profile eligibility আলাদা DB query দিয়ে যাচাই হয় (isDoctorProfileEligible)।
 */
export function isEligibleDoctor(user: UserEligibilityRecord): boolean {
  return (
    user.role === "doctor" &&
    isActiveAccountStatus(user) &&
    isEmailVerified(user)
  );
}

/**
 * Doctor profile eligibility — approved ও verifiedBadge উভয়ই true হতে হবে।
 * doctor-verification.ts-এর existing public eligibility rule পুনরায় ব্যবহার।
 */
export function isDoctorProfileEligible(profile: Document): boolean {
  return (
    profile.verificationStatus === "approved" &&
    profile.verifiedBadge === true
  );
}

/**
 * User account DB থেকে পড়ে eligibility যাচাই করে।
 * membershipType অনুযায়ী role যাচাই করে; doctor হলে profile-ও যাচাই করে।
 * Default deny — কোনো record না পেলে false।
 */
export async function checkMembershipEligibility(
  db: Db,
  userId: ObjectId,
  membershipType: MembershipType,
): Promise<{ eligible: boolean; reason: string }> {
  // User account DB থেকে পড়ি — client-supplied role বিশ্বাস নেই।
  const user = await db
    .collection("user")
    .findOne(
      { _id: userId },
      { projection: { role: 1, accountStatus: 1, emailVerified: 1 } },
    );

  if (!user) {
    return { eligible: false, reason: "User account not found." };
  }

  const userRecord: UserEligibilityRecord = {
    _id: userId,
    role: typeof user.role === "string" ? user.role : "",
    accountStatus: typeof user.accountStatus === "string" ? user.accountStatus : undefined,
    emailVerified: typeof user.emailVerified === "boolean" ? user.emailVerified : undefined,
  };

  if (membershipType === "operator") {
    if (!isEligibleOperator(userRecord)) {
      return {
        eligible: false,
        reason: "User must have an active verified operator account.",
      };
    }
    return { eligible: true, reason: "" };
  }

  // Doctor membership — user account ও doctor profile উভয় যাচাই।
  if (!isEligibleDoctor(userRecord)) {
    return {
      eligible: false,
      reason: "User must have an active verified doctor account.",
    };
  }

  const profile = await db
    .collection(DOCTOR_COLLECTION)
    .findOne(
      { userId },
      { projection: { verificationStatus: 1, verifiedBadge: 1 } },
    );

  if (!profile || !isDoctorProfileEligible(profile)) {
    return {
      eligible: false,
      reason: "Doctor must have an approved verified profile.",
    };
  }

  return { eligible: true, reason: "" };
}

// ───────────────────────────────────────────────
// Facility eligibility check
// ───────────────────────────────────────────────

/**
 * Facility active কিনা DB থেকে যাচাই করে।
 * Suspended বা অস্তিত্বহীন facility-তে membership eligible নয়।
 */
export async function checkFacilityEligibility(
  db: Db,
  facilityId: ObjectId,
): Promise<{ eligible: boolean; reason: string }> {
  const facility = await db
    .collection<FacilityDocument>(FACILITY_COLLECTION)
    .findOne(
      { _id: facilityId },
      { projection: { status: 1 } },
    );

  if (!facility) {
    return { eligible: false, reason: "Facility not found." };
  }
  if (facility.status !== "active") {
    return { eligible: false, reason: "Facility is not active." };
  }
  return { eligible: true, reason: "" };
}

// ───────────────────────────────────────────────
// Membership lookup functions
// ───────────────────────────────────────────────

/**
 * Active membership খোঁজে — facility-scoped access check-এর জন্য।
 * Active না হলে null — pending বা revoked membership access দেয় না।
 */
export async function findActiveMembership(
  db: Db,
  userId: ObjectId,
  facilityId: ObjectId,
  membershipType: MembershipType,
): Promise<FacilityMembershipDocument | null> {
  const doc = await db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .findOne({
      userId,
      facilityId,
      membershipType,
      status: "active",
    });
  return doc ?? null;
}

/**
 * User-এর সব membership list করে — নিজের membership দেখার জন্য।
 * Cross-facility access deny — শুধু নির্দিষ্ট facilityId filter দিলে সেই facility-রটা।
 */
export async function listMembershipsByUser(
  db: Db,
  userId: ObjectId,
  options: { facilityId?: ObjectId; status?: MembershipStatus } = {},
): Promise<FacilityMembershipDocument[]> {
  const filter: Record<string, unknown> = { userId };
  if (options.facilityId) filter.facilityId = options.facilityId;
  if (options.status) filter.status = options.status;

  return db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
}

/**
 * Facility-এর সব membership list করে — admin ও operator management-এর জন্য।
 */
export async function listMembershipsByFacility(
  db: Db,
  facilityId: ObjectId,
  options: {
    status?: MembershipStatus;
    membershipType?: MembershipType;
    page?: number;
    limit?: number;
  } = {},
): Promise<{ items: FacilityMembershipDocument[]; total: number }> {
  const filter: Record<string, unknown> = { facilityId };
  if (options.status) filter.status = options.status;
  if (options.membershipType) filter.membershipType = options.membershipType;

  const page = options.page ?? 1;
  const limit = options.limit ?? 20;

  const [items, total] = await Promise.all([
    db
      .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    db
      .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
      .countDocuments(filter),
  ]);

  return { items, total };
}

// ───────────────────────────────────────────────
// Membership status transition (atomic)
// ───────────────────────────────────────────────

export type MembershipTransitionResult =
  | { success: true; membership: FacilityMembershipDocument }
  | { success: false; reason: "not_found" | "invalid_transition" | "conflict" };

/**
 * Atomic conditional status transition — concurrent state change নিরাপদে ধরে।
 * current status-এ filter করে; অন্য কেউ আগে বদলে ফেললে conflict।
 * Audit fields server-side সেট হয় — client-supplied updatedBy বিশ্বাস নেই।
 */
export async function transitionMembershipStatus(
  db: Db,
  membershipId: ObjectId,
  currentStatus: MembershipStatus,
  nextStatus: MembershipStatus,
  actorId: ObjectId,
): Promise<MembershipTransitionResult> {
  if (!canTransitionMembershipStatus(currentStatus, nextStatus)) {
    return { success: false, reason: "invalid_transition" };
  }

  const now = new Date();
  const setFields: Record<string, unknown> = {
    status: nextStatus,
    updatedBy: actorId,
    updatedAt: now,
  };

  // Approval audit।
  if (nextStatus === "active") {
    setFields.approvedAt = now;
    setFields.approvedBy = actorId;
  }
  // Revocation audit।
  if (nextStatus === "revoked") {
    setFields.revokedAt = now;
    setFields.revokedBy = actorId;
  }

  // current status filter দিয়ে atomic update — concurrent double-transition প্রতিরোধ।
  const updated = await db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .findOneAndUpdate(
      { _id: membershipId, status: currentStatus },
      { $set: setFields },
      { returnDocument: "after" },
    );

  if (!updated) {
    // Document পাওয়া যায়নি বা status ইতোমধ্যে বদলে গেছে।
    const existing = await db
      .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
      .findOne({ _id: membershipId }, { projection: { status: 1 } });
    return existing
      ? { success: false, reason: "conflict" }
      : { success: false, reason: "not_found" };
  }

  return { success: true, membership: updated };
}

// ───────────────────────────────────────────────
// Doctor affiliation helpers
// ───────────────────────────────────────────────

/**
 * Doctor-এর active facility affiliation খোঁজে।
 * Active membership + active facility উভয়ই লাগবে; না থাকলে null।
 * Slot-এর facility নির্ধারণে ব্যবহার হয়।
 */
export async function findActiveDoctorFacility(
  db: Db,
  userId: ObjectId,
): Promise<ObjectId | null> {
  const memberships = await db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .find({ userId, membershipType: "doctor", status: "active" })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();
  if (memberships.length === 0) return null;

  const facilityIds = memberships.map((m) => m.facilityId);
  const facility = await db
    .collection(FACILITY_COLLECTION)
    .findOne({ _id: { $in: facilityIds }, status: "active" }, { projection: { _id: 1 } });
  return facility ? (facility._id as ObjectId) : null;
}

/** Facility-তে active doctor membership-এর userId গুলো। */
export async function listActiveDoctorUserIds(
  db: Db,
  facilityId: ObjectId,
): Promise<ObjectId[]> {
  const memberships = await db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .find({ facilityId, membershipType: "doctor", status: "active" })
    .toArray();
  return memberships.map((m) => m.userId);
}

// ───────────────────────────────────────────────
// Facility-scoped access check
// ───────────────────────────────────────────────

export interface FacilityScopedAccessResult {
  allowed: boolean;
  reason: string;
}

/**
 * Facility-scoped access check — membership ও facility উভয় live DB থেকে যাচাই।
 * Default deny — কোনো শর্ত পূরণ না হলে allowed: false।
 * Account suspension বা facility suspension উভয়েই access block করে।
 * Cross-facility access denied — membership facilityId মিলতে হবে।
 */
export async function checkFacilityScopedAccess(
  db: Db,
  userId: ObjectId,
  facilityId: ObjectId,
  membershipType: MembershipType,
): Promise<FacilityScopedAccessResult> {
  // Facility active কিনা যাচাই।
  const facilityCheck = await checkFacilityEligibility(db, facilityId);
  if (!facilityCheck.eligible) {
    return { allowed: false, reason: facilityCheck.reason };
  }

  // Active membership আছে কিনা যাচাই।
  const membership = await findActiveMembership(db, userId, facilityId, membershipType);
  if (!membership) {
    return { allowed: false, reason: "No active membership for this facility." };
  }

  // User account এখনো active ও verified কিনা live DB থেকে যাচাই।
  const user = await db
    .collection("user")
    .findOne(
      { _id: userId },
      { projection: { role: 1, accountStatus: 1, emailVerified: 1 } },
    );

  if (!user || !isActiveAccountStatus(user) || !isEmailVerified(user)) {
    return { allowed: false, reason: "User account is inactive or unverified." };
  }

  return { allowed: true, reason: "" };
}

// ───────────────────────────────────────────────
// Index initialization — module-level singleton
// ───────────────────────────────────────────────

let membershipIndexesPromise: Promise<void> | undefined;

/**
 * facility_memberships collection-এর index একবারই তৈরি হয়।
 * Unique compound index duplicate membership atomically ধরে।
 */
export function ensureMembershipIndexes(db: Db): Promise<void> {
  membershipIndexesPromise ??= Promise.all([
    // Duplicate membership atomically ধরে — একই user/facility/type এর duplicate বন্ধ।
    db.collection(FACILITY_MEMBERSHIP_COLLECTION).createIndex(
      { facilityId: 1, userId: 1, membershipType: 1 },
      { unique: true },
    ),
    // Facility-এর সব membership lookup।
    db.collection(FACILITY_MEMBERSHIP_COLLECTION).createIndex(
      { facilityId: 1, status: 1, _id: -1 },
    ),
    // User-এর সব membership lookup।
    db.collection(FACILITY_MEMBERSHIP_COLLECTION).createIndex(
      { userId: 1, status: 1, _id: -1 },
    ),
    // Active membership fast lookup — facility-scoped access check-এর জন্য।
    db.collection(FACILITY_MEMBERSHIP_COLLECTION).createIndex(
      { userId: 1, facilityId: 1, membershipType: 1, status: 1 },
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      // ব্যর্থ হলে promise reset করি যাতে পরের request আবার চেষ্টা করতে পারে।
      membershipIndexesPromise = undefined;
      throw error;
    });

  return membershipIndexesPromise;
}
