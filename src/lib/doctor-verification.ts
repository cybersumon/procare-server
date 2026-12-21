import type { Db } from "mongodb";
import { z } from "zod";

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
  })
  .strict();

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

export const publicDoctorQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  search: z.string().trim().max(100).optional(),
  specialty: z.string().trim().max(80).optional(),
  city: z.string().trim().max(80).optional(),
  minFee: z.coerce.number().int().min(0).optional(),
  maxFee: z.coerce.number().int().min(0).optional(),
  sort: z.enum(["newest", "fee_asc", "fee_desc"]).default("newest"),
});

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

  if (query.specialty) {
    match.specialty = { $regex: `^${escapeRegex(query.specialty)}$`, $options: "i" };
  }
  if (query.city) {
    match.city = { $regex: `^${escapeRegex(query.city)}$`, $options: "i" };
  }
  if (query.minFee !== undefined || query.maxFee !== undefined) {
    const feeFilter: Record<string, number> = {};
    if (query.minFee !== undefined) feeFilter.$gte = query.minFee;
    if (query.maxFee !== undefined) feeFilter.$lte = query.maxFee;
    match.consultationFee = feeFilter;
  }
  if (query.search) {
    const safeSearch = escapeRegex(query.search);
    match.$or = [
      { name: { $regex: safeSearch, $options: "i" } },
      { specialty: { $regex: safeSearch, $options: "i" } },
      { clinic: { $regex: safeSearch, $options: "i" } },
      { city: { $regex: safeSearch, $options: "i" } },
    ];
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
  verifiedBadge: 1,
  createdAt: 1,
  updatedAt: 1,
};

let indexesPromise: Promise<void> | undefined;

export function ensureDoctorIndexes(db: Db): Promise<void> {
  indexesPromise ??= Promise.all([
    db.collection(DOCTOR_COLLECTION).createIndex({ userId: 1 }, { unique: true }),
    db.collection(DOCTOR_COLLECTION).createIndex({ registrationNumber: 1 }, { unique: true }),
    db.collection(DOCTOR_COLLECTION).createIndex({ verificationStatus: 1, verifiedBadge: 1, _id: -1 }),
    db.collection(DOCTOR_COLLECTION).createIndex({ specialty: 1, city: 1, consultationFee: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesPromise = undefined;
      throw error;
    });

  return indexesPromise;
}
