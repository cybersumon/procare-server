import { ObjectId, type ClientSession, type Db, type Document } from "mongodb";
import { z } from "zod";

import { FACILITY_COLLECTION } from "./facilities.js";

export const FACILITY_CHANGE_REQUEST_COLLECTION = "facility_change_requests";

// ───────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────

export type ChangeRequestStatus = "pending" | "approved" | "rejected";

/** Operator যে fields পরিবর্তনের অনুরোধ করতে পারবেন। */
export interface ProposedFacilityChanges {
  name?: string;
  address?: string;
  city?: string;
  phone?: string;
  email?: string;
  website?: string;
  description?: string;
  logoUrl?: string;
  imageUrl?: string;
}

export interface FacilityChangeRequestDocument extends Document {
  _id: ObjectId;
  facilityId: ObjectId;
  membershipId: ObjectId;
  requestedBy: ObjectId;
  status: ChangeRequestStatus;
  proposedChanges: ProposedFacilityChanges;
  // Snapshot-এ অনুপস্থিত field null হিসেবে রাখা হয়, তাই string | null অনুমোদিত।
  originalValues: Partial<Record<keyof ProposedFacilityChanges, string | null>>;
  reviewedBy?: ObjectId;
  reviewedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

// ───────────────────────────────────────────────
// Zod schemas
// ───────────────────────────────────────────────

/**
 * Operator-এর change request payload যাচাই করে।
 * Protected fields (slug, type, departmentIds, status) accept করে না।
 * কমপক্ষে একটি field দিতে হবে।
 */
export const createChangeRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    address: z.string().trim().min(5).max(300).optional(),
    city: z.string().trim().min(2).max(80).optional(),
    phone: z.string().trim().max(30).optional(),
    email: z.email().optional(),
    website: z.url().max(300).optional(),
    description: z.string().trim().max(1000).optional(),
    logoUrl: z.url().max(500).optional(),
    imageUrl: z.url().max(500).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one proposed change field is required.",
  });

/** Admin review — approve বা reject। */
export const reviewChangeRequestSchema = z
  .object({
    action: z.enum(["approve", "reject"]),
    rejectionReason: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine(
    (data) => data.action !== "reject" || Boolean(data.rejectionReason),
    { message: "Rejection reason is required when rejecting.", path: ["rejectionReason"] },
  );

/** Change request list query। */
export const changeRequestListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
});

// ───────────────────────────────────────────────
// Serializer
// ───────────────────────────────────────────────

export function serializeChangeRequest(doc: FacilityChangeRequestDocument) {
  return {
    id: String(doc._id),
    facilityId: String(doc.facilityId),
    membershipId: String(doc.membershipId),
    requestedBy: String(doc.requestedBy),
    status: doc.status,
    proposedChanges: doc.proposedChanges,
    originalValues: doc.originalValues,
    reviewedBy: doc.reviewedBy ? String(doc.reviewedBy) : null,
    reviewedAt: doc.reviewedAt ?? null,
    rejectionReason: doc.rejectionReason ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ───────────────────────────────────────────────
// Atomic approval — transaction দিয়ে facility update ও request approval একসাথে
// ───────────────────────────────────────────────

export type ApproveChangeRequestResult =
  | { success: true; request: FacilityChangeRequestDocument }
  | { success: false; reason: "not_found" | "conflict" | "facility_missing" };

/** Transaction rollback-এর জন্য sentinel error — route 409-এ map করে। */
export const STALE_CHANGE_REQUEST_ERROR = "stale_change_request";

/**
 * Change request approve করে facility-ও একই transaction-এ update করে।
 * findOneAndUpdate({ status: "pending" }) দিয়ে stale/duplicate approval atomically ধরে।
 * Optimistic concurrency: originalValues-এর সাথে facility-র বর্তমান মান মিলিয়ে দেখি;
 * না মিললে throw করে transaction rollback করি, যাতে request "approved" না হয়।
 */
export async function applyApprovedChangeRequest(
  db: Db,
  facilityId: ObjectId,
  requestId: ObjectId,
  adminId: ObjectId,
  session: ClientSession,
): Promise<ApproveChangeRequestResult> {
  const now = new Date();

  // Atomic: শুধু pending request approve হয়; ইতোমধ্যে reviewed হলে conflict।
  // facilityId filter cross-facility approval আটকায়।
  const updated = await db
    .collection<FacilityChangeRequestDocument>(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOneAndUpdate(
      { _id: requestId, facilityId, status: "pending" },
      {
        $set: {
          status: "approved",
          reviewedBy: adminId,
          reviewedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after", session },
    );

  if (!updated) {
    // Pending নেই — হয় not_found, হয় ইতোমধ্যে reviewed।
    const existing = await db
      .collection<FacilityChangeRequestDocument>(FACILITY_CHANGE_REQUEST_COLLECTION)
      .findOne({ _id: requestId, facilityId }, { projection: { status: 1 }, session });
    return existing
      ? { success: false, reason: "conflict" }
      : { success: false, reason: "not_found" };
  }

  // Facility-র বর্তমান মান পড়ি এবং originalValues-এর সাথে তুলনা করি।
  const facility = await db
    .collection<Record<string, unknown>>(FACILITY_COLLECTION)
    .findOne({ _id: updated.facilityId }, { session });

  if (!facility) {
    // Facility পাওয়া যায়নি — transaction-এ throw করলে rollback হবে।
    throw new Error("facility_missing");
  }

  // শুধু proposedChanges-এর field গুলোই তুলনা করি; অনুপস্থিত/null মান একই ধরায় normalize।
  const proposedKeys = Object.keys(updated.proposedChanges ?? {});
  const originalValues = (updated.originalValues ?? {}) as Record<string, unknown>;
  const stale = proposedKeys.some((key) => {
    const expected = originalValues[key] ?? null;
    const actual = facility[key] ?? null;
    return actual !== expected;
  });

  if (stale) {
    // Stale request — throw করলে transaction rollback হয়, request pending-ই থাকে।
    throw new Error(STALE_CHANGE_REQUEST_ERROR);
  }

  // Proposed changes facility-তে apply করি।
  const facilityResult = await db
    .collection(FACILITY_COLLECTION)
    .updateOne(
      { _id: updated.facilityId },
      { $set: { ...updated.proposedChanges, updatedAt: now } },
      { session },
    );

  if (facilityResult.matchedCount !== 1) {
    // Facility পাওয়া যায়নি — transaction-এ throw করলে rollback হবে।
    throw new Error("facility_missing");
  }

  return { success: true, request: updated };
}

// ───────────────────────────────────────────────
// Index initialization
// ───────────────────────────────────────────────

let changeRequestIndexesPromise: Promise<void> | undefined;

/**
 * facility_change_requests collection-এর index একবারই তৈরি হয়।
 */
export function ensureChangeRequestIndexes(db: Db): Promise<void> {
  changeRequestIndexesPromise ??= Promise.all([
    // Facility-এর pending requests দ্রুত খোঁজা।
    db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).createIndex(
      { facilityId: 1, status: 1, _id: -1 },
    ),
    // Operator নিজের requests দেখতে।
    db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).createIndex(
      { requestedBy: 1, facilityId: 1, status: 1, _id: -1 },
    ),
    // Membership-এর বিপরীতে requests।
    db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).createIndex(
      { membershipId: 1, _id: -1 },
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      changeRequestIndexesPromise = undefined;
      throw error;
    });

  return changeRequestIndexesPromise;
}
