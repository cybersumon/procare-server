import type { Db, Document } from "mongodb";
import { z } from "zod";

import { REVIEW_COLLECTION } from "./reviews.js";

export const DOCTOR_COLLECTION = "doctor_profiles";

export type VerificationStatus = "pending" | "approved" | "rejected";

export const doctorApplicationSchema = z
  .object({
    specialty: z.string().trim().min(2).max(80),
    clinic: z.string().trim().min(2).max(120),
    city: z.string().trim().min(2).max(80),
    qualifications: z.string().trim().min(2).max(200),
    registrationNumber: z.string().trim().min(3).max(60),
    consultationFee: z.coerce.number().int().min(100).max(100_000),
    credentialDocument: z
      .object({
        label: z.string().trim().min(2).max(100),
        reference: z.string().trim().min(5).max(500),
      })
      .strict(),
    avatarUrl: z.string().trim().url().max(500).optional(),
    bio: z.string().trim().max(1000).optional(),
    experienceYears: z.coerce.number().int().min(0).max(70).optional(),
    languages: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    conditionsTreated: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  })
  .strict();

// Approved ডাক্তার কেবল প্রোফাইলের নিরাপদ তথ্য হালনাগাদ করতে পারবেন; verification/role/credential বদলানো যাবে না।
export const doctorProfileUpdateSchema = z
  .object({
    clinic: z.string().trim().min(2).max(120).optional(),
    city: z.string().trim().min(2).max(80).optional(),
    qualifications: z.string().trim().min(2).max(200).optional(),
    consultationFee: z.coerce.number().int().min(100).max(100_000).optional(),
    bio: z.string().trim().max(1000).optional(),
    experienceYears: z.coerce.number().int().min(0).max(70).optional(),
    languages: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    conditionsTreated: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    avatarUrl: z.string().trim().url().max(500).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one profile field is required.",
  });

export const adminApplicationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  search: z.string().trim().max(100).optional(),
});

export const doctorReviewSchema = z
  .object({
    action: z.enum(["approve", "reject"]),
    rejectionReason: z.string().trim().min(3).max(500).optional(),
  })
  .strict()
  .refine(
    (data) => data.action !== "reject" || Boolean(data.rejectionReason),
    {
      message: "Rejection reason is required when rejecting an application.",
      path: ["rejectionReason"],
    },
  );

export const doctorBadgeSchema = z
  .object({
    verifiedBadge: z.boolean(),
  })
  .strict();

export const publicDoctorQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(12),
    name: z.string().trim().max(100).optional(),
    search: z.string().trim().max(100).optional(),
    specialty: z.string().trim().max(80).optional(),
    department: z.string().trim().max(80).optional(),
    city: z.string().trim().max(80).optional(),
    location: z.string().trim().max(80).optional(),
    condition: z.string().trim().max(80).optional(),
    minFee: z.coerce.number().int().min(0).optional(),
    maxFee: z.coerce.number().int().min(0).optional(),
    /** ন্যূনতম অভিজ্ঞতা (বছর) — `experienceYears >= minExperience`। */
    minExperience: z.coerce.number().int().min(0).max(70).optional(),
    /** শুধু যাদের আসন্ন available slot আছে (online / in_person / যেকোনো)। */
    availability: z.enum(["any", "online", "in_person"]).optional(),
    sort: z.enum(["newest", "fee_asc", "fee_desc", "rating_desc"]).default("newest"),
  })
  .refine(
    (data) => data.minFee === undefined || data.maxFee === undefined || data.minFee <= data.maxFee,
    { message: "minFee cannot exceed maxFee.", path: ["minFee"] },
  );

export type PublicDoctorSort = "newest" | "fee_asc" | "fee_desc" | "rating_desc";

export function getPublicDoctorSort(sort: PublicDoctorSort): Record<string, 1 | -1> {
  if (sort === "fee_asc") return { consultationFee: 1, _id: -1 };
  if (sort === "fee_desc") return { consultationFee: -1, _id: -1 };
  if (sort === "rating_desc") return { averageRating: -1, reviewCount: -1, _id: -1 };
  return { _id: -1 };
}

// Pending বা approved আবেদন থাকলে নতুন করে duplicate আবেদন জমা দেওয়া যাবে না।
export function canSubmitApplication(existingStatus?: string): boolean {
  return existingStatus === undefined || existingStatus === "rejected";
}

// কেবল pending আবেদনই admin approve বা reject করতে পারবেন।
export function canTransitionVerificationStatus(
  currentStatus: unknown,
  action: "approve" | "reject",
): boolean {
  return currentStatus === "pending" && (action === "approve" || action === "reject");
}

// কেবল approved ডাক্তারের verified badge পরিবর্তন করা যাবে।
export function canToggleBadge(verificationStatus: unknown): boolean {
  return verificationStatus === "approved";
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildPublicDoctorMatch(query: z.infer<typeof publicDoctorQuerySchema>): Record<string, unknown> {
  const match: Record<string, unknown> = {
    verificationStatus: "approved",
    verifiedBadge: true,
  };

  if (query.minFee !== undefined || query.maxFee !== undefined) {
    const feeFilter: Record<string, number> = {};
    if (query.minFee !== undefined) feeFilter.$gte = query.minFee;
    if (query.maxFee !== undefined) feeFilter.$lte = query.maxFee;
    match.consultationFee = feeFilter;
  }

  // অভিজ্ঞতা ফিল্টার — `experienceYears` না থাকলে doctor বাদ পড়ে (অনুমান নয়)।
  if (query.minExperience !== undefined) {
    match.experienceYears = { $gte: query.minExperience };
  }

  const andClauses: Record<string, unknown>[] = [];
  if (query.name) {
    andClauses.push({ name: { $regex: escapeRegex(query.name), $options: "i" } });
  }
  if (query.specialty) {
    andClauses.push({
      specialty: { $regex: `^${escapeRegex(query.specialty)}$`, $options: "i" },
    });
  }
  if (query.department) {
    andClauses.push({
      specialty: { $regex: `^${escapeRegex(query.department)}$`, $options: "i" },
    });
  }
  if (query.city) {
    andClauses.push({ city: { $regex: `^${escapeRegex(query.city)}$`, $options: "i" } });
  }
  if (query.location) {
    andClauses.push({ city: { $regex: `^${escapeRegex(query.location)}$`, $options: "i" } });
  }
  if (query.condition) {
    const safeCondition = escapeRegex(query.condition);
    andClauses.push({
      $or: [
        { conditionsTreated: { $regex: safeCondition, $options: "i" } },
        { specialty: { $regex: safeCondition, $options: "i" } },
        { bio: { $regex: safeCondition, $options: "i" } },
        { qualifications: { $regex: safeCondition, $options: "i" } },
      ],
    });
  }
  if (query.search) {
    const safeSearch = escapeRegex(query.search);
    andClauses.push({
      $or: [
        { name: { $regex: safeSearch, $options: "i" } },
        { specialty: { $regex: safeSearch, $options: "i" } },
        { clinic: { $regex: safeSearch, $options: "i" } },
        { city: { $regex: safeSearch, $options: "i" } },
        { qualifications: { $regex: safeSearch, $options: "i" } },
        { conditionsTreated: { $regex: safeSearch, $options: "i" } },
      ],
    });
  }
  if (andClauses.length > 0) {
    match.$and = andClauses;
  }

  return match;
}

export const publicDoctorProjection = {
  _id: 0,
  id: { $toString: "$_id" },
  userId: { $toString: "$userId" },
  name: 1,
  specialty: 1,
  clinic: 1,
  city: 1,
  qualifications: 1,
  consultationFee: 1,
  avatarUrl: 1,
  bio: 1,
  experienceYears: 1,
  languages: 1,
  conditionsTreated: 1,
  averageRating: 1,
  reviewCount: { $ifNull: ["$reviewCount", 0] },
  // প্রকৃত schedule থেকে আসা availability — অনুমান নয়।
  nextAvailableAt: 1,
  availableModes: 1,
  verifiedBadge: 1,
  createdAt: 1,
  updatedAt: 1,
};

export function publicDoctorAccountEligibilityStages(): Document[] {
  return [
    {
      $lookup: {
        from: "user",
        localField: "userId",
        foreignField: "_id",
        as: "account",
      },
    },
    { $unwind: "$account" },
    {
      $match: {
        "account.role": { $in: ["doctor", "operator"] },
        $or: [
          { "account.accountStatus": "active" },
          { "account.accountStatus": { $exists: false } },
        ],
      },
    },
  ];
}

// Public rating fields are recalculated from saved reviews to avoid stale or invented scores.
export function publicDoctorReviewStatsStages(): Document[] {
  return [
    {
      $lookup: {
        from: REVIEW_COLLECTION,
        localField: "_id",
        foreignField: "doctorId",
        as: "_publicReviews",
      },
    },
    {
      $addFields: {
        averageRating: {
          $cond: [
            { $gt: [{ $size: "$_publicReviews" }, 0] },
            { $avg: "$_publicReviews.rating" },
            null,
          ],
        },
        reviewCount: { $size: "$_publicReviews" },
      },
    },
    { $project: { _publicReviews: 0 } },
  ];
}

/**
 * প্রতিটি doctor-এর প্রকৃত আসন্ন availability বের করার stage।
 * `schedules` collection-এর `slots` array থেকে শুধু `state: "available"` ও ভবিষ্যতের
 * `startAt` নিয়ে `nextAvailableAt` (সবচেয়ে কাছের slot) ও `availableModes`
 * (online / in_person) হিসাব করি। কোনো অনুমান নয় — "Available Now" এর মতো দাবি করি না,
 * কারণ scheduling system instant-consult queue সমর্থন করে না।
 */
export function publicDoctorAvailabilitySummaryStages(now = new Date()): Document[] {
  return [
    {
      $lookup: {
        from: "schedules",
        let: { doctorId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$doctorId", "$$doctorId"] },
            },
          },
          { $unwind: "$slots" },
          { $match: { "slots.state": "available", "slots.startAt": { $gte: now } } },
          {
            $group: {
              _id: null,
              nextAvailableAt: { $min: "$slots.startAt" },
              modes: { $addToSet: "$slots.mode" },
            },
          },
        ],
        as: "_availability",
      },
    },
    {
      $addFields: {
        nextAvailableAt: {
          $ifNull: [{ $arrayElemAt: ["$_availability.nextAvailableAt", 0] }, null],
        },
        availableModes: {
          $ifNull: [{ $arrayElemAt: ["$_availability.modes", 0] }, []],
        },
      },
    },
    { $project: { _availability: 0 } },
  ];
}

/**
 * `availability` ফিল্টার — উপরের summary stage-এর ফলাফলের উপর ভিত্তি করে।
 * `any` হলে যেকোনো mode-এ আসন্ন slot থাকলেই যথেষ্ট; নির্দিষ্ট mode হলে সেটি থাকতে হবে।
 */
export function publicDoctorAvailabilityFilterStages(
  availability: "any" | "online" | "in_person",
): Document[] {
  if (availability === "any") {
    return [{ $match: { nextAvailableAt: { $ne: null } } }];
  }
  return [{ $match: { availableModes: availability } }];
}

export function buildPublicDoctorPipelines(
  query: z.infer<typeof publicDoctorQuerySchema>,
  now = new Date(),
): { data: Document[]; count: Document[] } {
  const basePipeline: Document[] = [
    { $match: buildPublicDoctorMatch(query) },
    ...publicDoctorAccountEligibilityStages(),
    // Availability summary সবসময় হিসাব করি — card-এ প্রকৃত next slot দেখানোর জন্য।
    ...publicDoctorAvailabilitySummaryStages(now),
    ...(query.availability ? publicDoctorAvailabilityFilterStages(query.availability) : []),
  ];

  return {
    data: [
      ...basePipeline,
      ...publicDoctorReviewStatsStages(),
      { $sort: getPublicDoctorSort(query.sort) },
      { $skip: (query.page - 1) * query.limit },
      { $limit: query.limit },
      { $project: publicDoctorProjection },
    ],
    count: [...basePipeline, { $count: "total" }],
  };
}

export function getPublicDoctorTotal(countResult: readonly Document[]): number {
  const total = countResult[0]?.total;
  return typeof total === "number" ? total : 0;
}

let indexesPromise: Promise<void> | undefined;

export function ensureDoctorIndexes(db: Db): Promise<void> {
  indexesPromise ??= Promise.all([
    db.collection(DOCTOR_COLLECTION).createIndex({ userId: 1 }, { unique: true }),
    db.collection(DOCTOR_COLLECTION).createIndex({ registrationNumber: 1 }, { unique: true }),
    db.collection(DOCTOR_COLLECTION).createIndex({ verificationStatus: 1, verifiedBadge: 1, _id: -1 }),
    db.collection(DOCTOR_COLLECTION).createIndex({ verificationStatus: 1, verifiedBadge: 1, averageRating: -1, _id: -1 }),
    db.collection(DOCTOR_COLLECTION).createIndex({ specialty: 1, city: 1, consultationFee: 1 }),
    db.collection(DOCTOR_COLLECTION).createIndex({ conditionsTreated: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesPromise = undefined;
      throw error;
    });

  return indexesPromise;
}
