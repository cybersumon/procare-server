import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

import { APPOINTMENT_COLLECTION } from "./appointments.js";
import {
  DOCTOR_COLLECTION,
  publicDoctorAccountEligibilityStages,
  publicDoctorProjection,
  publicDoctorReviewStatsStages,
} from "./doctor-verification.js";
import { FACILITY_COLLECTION, type FacilityDocument } from "./facilities.js";
import { REVIEW_COLLECTION } from "./reviews.js";

export const HOMEPAGE_CONFIG_COLLECTION = "homepage_config";
export const HOMEPAGE_CONFIG_ID = "homepage";

/** Selection limits — admin configuration ও public response উভয়ই এগুলো মানে। */
export const HOMEPAGE_LIMITS = {
  heroDoctors: 5,
  featuredSpecialists: 6,
  featuredFacilities: 6,
  testimonials: 6,
} as const;

// ───────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────

export interface HomepageConfigDocument extends Document {
  _id: string;
  heroDoctorIds: ObjectId[];
  featuredSpecialistIds: ObjectId[];
  featuredFacilityIds: ObjectId[];
  updatedBy?: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface HomepageConfigInput {
  heroDoctorIds?: string[];
  featuredSpecialistIds?: string[];
  featuredFacilityIds?: string[];
}

// ───────────────────────────────────────────────
// Zod schemas
// ───────────────────────────────────────────────

const objectIdString = z.string().trim().refine((value) => ObjectId.isValid(value), {
  message: "Invalid ObjectId.",
});

function uniqueIdList(max: number) {
  return z
    .array(objectIdString)
    .max(max, `At most ${max} selections are allowed.`)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Duplicate IDs are not allowed.",
    });
}

/** Admin homepage configuration update — strict, partial, allowlisted fields only। */
export const homepageConfigUpdateSchema = z
  .object({
    heroDoctorIds: uniqueIdList(HOMEPAGE_LIMITS.heroDoctors).optional(),
    featuredSpecialistIds: uniqueIdList(HOMEPAGE_LIMITS.featuredSpecialists).optional(),
    featuredFacilityIds: uniqueIdList(HOMEPAGE_LIMITS.featuredFacilities).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one homepage configuration field is required.",
  });

// ───────────────────────────────────────────────
// Config read / write
// ───────────────────────────────────────────────

export function emptyHomepageConfig(): HomepageConfigDocument {
  const now = new Date(0);
  return {
    _id: HOMEPAGE_CONFIG_ID,
    heroDoctorIds: [],
    featuredSpecialistIds: [],
    featuredFacilityIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

export async function getHomepageConfig(db: Db): Promise<HomepageConfigDocument> {
  const doc = await db
    .collection<HomepageConfigDocument>(HOMEPAGE_CONFIG_COLLECTION)
    .findOne({ _id: HOMEPAGE_CONFIG_ID });
  if (!doc) return emptyHomepageConfig();
  return {
    ...doc,
    heroDoctorIds: Array.isArray(doc.heroDoctorIds) ? doc.heroDoctorIds : [],
    featuredSpecialistIds: Array.isArray(doc.featuredSpecialistIds) ? doc.featuredSpecialistIds : [],
    featuredFacilityIds: Array.isArray(doc.featuredFacilityIds) ? doc.featuredFacilityIds : [],
  };
}

export function serializeHomepageConfig(doc: HomepageConfigDocument) {
  return {
    heroDoctorIds: doc.heroDoctorIds.map(String),
    featuredSpecialistIds: doc.featuredSpecialistIds.map(String),
    featuredFacilityIds: doc.featuredFacilityIds.map(String),
    updatedBy: doc.updatedBy ? String(doc.updatedBy) : null,
    updatedAt: doc.updatedAt,
  };
}

// ───────────────────────────────────────────────
// Eligibility validation (admin selection)
// ───────────────────────────────────────────────

export interface SelectionValidationResult {
  valid: boolean;
  invalidDoctorIds: string[];
  invalidFacilityIds: string[];
}

/**
 * Admin-selected doctor/facility ID গুলো বর্তমানে public-eligible কিনা যাচাই করে।
 * Doctor: approved + verifiedBadge + active account (existing public eligibility)।
 * Facility: status active।
 */
export async function validateHomepageSelections(
  db: Db,
  input: HomepageConfigInput,
): Promise<SelectionValidationResult> {
  const doctorIds = [
    ...new Set([...(input.heroDoctorIds ?? []), ...(input.featuredSpecialistIds ?? [])]),
  ];
  const facilityIds = [...new Set(input.featuredFacilityIds ?? [])];

  const invalidDoctorIds: string[] = [];
  const invalidFacilityIds: string[] = [];

  if (doctorIds.length > 0) {
    const objectIds = doctorIds.map((id) => new ObjectId(id));
    const eligible = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        {
          $match: {
            _id: { $in: objectIds },
            verificationStatus: "approved",
            verifiedBadge: true,
          },
        },
        ...publicDoctorAccountEligibilityStages(),
        { $project: { _id: 1 } },
      ])
      .toArray();
    const eligibleSet = new Set(eligible.map((doc) => String(doc._id)));
    for (const id of doctorIds) {
      if (!eligibleSet.has(id)) invalidDoctorIds.push(id);
    }
  }

  if (facilityIds.length > 0) {
    const objectIds = facilityIds.map((id) => new ObjectId(id));
    const active = await db
      .collection(FACILITY_COLLECTION)
      .find({ _id: { $in: objectIds }, status: "active" }, { projection: { _id: 1 } })
      .toArray();
    const activeSet = new Set(active.map((doc) => String(doc._id)));
    for (const id of facilityIds) {
      if (!activeSet.has(id)) invalidFacilityIds.push(id);
    }
  }

  return {
    valid: invalidDoctorIds.length === 0 && invalidFacilityIds.length === 0,
    invalidDoctorIds,
    invalidFacilityIds,
  };
}

/**
 * Partial atomic update — শুধু প্রদত্ত field গুলো $set হয়; unspecified field অপরিবর্তিত থাকে।
 * Singleton document upsert করে; duplicate config তৈরি হয় না।
 */
export async function updateHomepageConfig(
  db: Db,
  input: HomepageConfigInput,
  adminId: ObjectId,
): Promise<HomepageConfigDocument> {
  const now = new Date();
  const setFields: Record<string, unknown> = {
    updatedBy: adminId,
    updatedAt: now,
  };
  if (input.heroDoctorIds !== undefined) {
    setFields.heroDoctorIds = input.heroDoctorIds.map((id) => new ObjectId(id));
  }
  if (input.featuredSpecialistIds !== undefined) {
    setFields.featuredSpecialistIds = input.featuredSpecialistIds.map((id) => new ObjectId(id));
  }
  if (input.featuredFacilityIds !== undefined) {
    setFields.featuredFacilityIds = input.featuredFacilityIds.map((id) => new ObjectId(id));
  }

  const updated = await db
    .collection<HomepageConfigDocument>(HOMEPAGE_CONFIG_COLLECTION)
    .findOneAndUpdate(
      { _id: HOMEPAGE_CONFIG_ID },
      {
        $set: setFields,
        $setOnInsert: {
          _id: HOMEPAGE_CONFIG_ID,
          heroDoctorIds: [],
          featuredSpecialistIds: [],
          featuredFacilityIds: [],
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: "after" },
    );

  if (!updated) throw new Error("Homepage configuration update failed.");
  return updated;
}

// ───────────────────────────────────────────────
// Public resolution
// ───────────────────────────────────────────────

/** Ordered ID list অনুযায়ী eligible doctor resolve করে; ineligible বাদ পড়ে, ক্রম অপরিবর্তিত। */
async function resolveOrderedDoctors(db: Db, ids: ObjectId[]): Promise<Document[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .collection(DOCTOR_COLLECTION)
    .aggregate([
      {
        $match: {
          _id: { $in: ids },
          verificationStatus: "approved",
          verifiedBadge: true,
        },
      },
      ...publicDoctorAccountEligibilityStages(),
      ...publicDoctorReviewStatsStages(),
      { $project: publicDoctorProjection },
    ])
    .toArray();
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  return ids.map((id) => byId.get(id.toHexString())).filter((row): row is Document => Boolean(row));
}

async function resolveOrderedFacilities(db: Db, ids: ObjectId[]): Promise<Document[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .collection<FacilityDocument>(FACILITY_COLLECTION)
    .find({ _id: { $in: ids }, status: "active" })
    .toArray();
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  return ids
    .map((id) => byId.get(id.toHexString()))
    .filter((row): row is FacilityDocument => Boolean(row))
    .map((facility) => ({
      id: String(facility._id),
      name: facility.name,
      slug: facility.slug,
      type: facility.type,
      description: facility.description ?? null,
      address: facility.address,
      city: facility.city,
      phone: facility.phone ?? null,
      email: facility.email ?? null,
      website: facility.website ?? null,
      logoUrl: facility.logoUrl ?? null,
      imageUrl: facility.imageUrl ?? null,
      departmentIds: facility.departmentIds.map(String),
      status: facility.status,
      createdAt: facility.createdAt,
      updatedAt: facility.updatedAt,
    }));
}

/** Public specialties — eligible doctor-দের specialty অনুযায়ী count, deterministic sort। */
export async function listPublicSpecialties(
  db: Db,
): Promise<Array<{ specialty: string; doctorCount: number }>> {
  const rows = await db
    .collection(DOCTOR_COLLECTION)
    .aggregate([
      { $match: { verificationStatus: "approved", verifiedBadge: true } },
      ...publicDoctorAccountEligibilityStages(),
      {
        $match: {
          specialty: { $type: "string", $ne: "" },
        },
      },
      { $group: { _id: "$specialty", doctorCount: { $sum: 1 } } },
      { $sort: { _id: 1 } },
      { $project: { _id: 0, specialty: "$_id", doctorCount: 1 } },
    ])
    .toArray();
  return rows.map((row) => ({
    specialty: String(row.specialty),
    doctorCount: typeof row.doctorCount === "number" ? row.doctorCount : 0,
  }));
}

/** Public statistics — actual DB counts; error গুলো silently zero হয় না। */
export async function getHomepageStatistics(db: Db): Promise<{
  eligibleDoctors: number;
  activeFacilities: number;
  specialties: number;
  completedAppointments: number;
}> {
  const [doctorRows, facilityCount, specialtyRows, completedCount] = await Promise.all([
    db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        { $match: { verificationStatus: "approved", verifiedBadge: true } },
        ...publicDoctorAccountEligibilityStages(),
        { $count: "total" },
      ])
      .toArray(),
    db.collection(FACILITY_COLLECTION).countDocuments({ status: "active" }),
    listPublicSpecialties(db),
    db.collection(APPOINTMENT_COLLECTION).countDocuments({ status: "completed" }),
  ]);

  const eligibleDoctors = typeof doctorRows[0]?.total === "number" ? doctorRows[0].total : 0;
  return {
    eligibleDoctors,
    activeFacilities: facilityCount,
    specialties: specialtyRows.length,
    completedAppointments: completedCount,
  };
}

/** Public testimonials — eligible doctor-দের recent reviews; patient identity কখনো প্রকাশ পায় না। */
export async function listPublicTestimonials(
  db: Db,
  limit: number = HOMEPAGE_LIMITS.testimonials,
): Promise<
  Array<{
    id: string;
    rating: number;
    feedback: string;
    createdAt: Date;
    doctorName: string;
    doctorSpecialty: string;
  }>
> {
  const eligibleDoctors = await db
    .collection(DOCTOR_COLLECTION)
    .aggregate([
      { $match: { verificationStatus: "approved", verifiedBadge: true } },
      ...publicDoctorAccountEligibilityStages(),
      { $project: { _id: 1, name: 1, specialty: 1 } },
    ])
    .toArray();
  if (eligibleDoctors.length === 0) return [];

  const doctorMap = new Map(eligibleDoctors.map((doc) => [String(doc._id), doc]));
  const reviews = await db
    .collection(REVIEW_COLLECTION)
    .find({ doctorId: { $in: eligibleDoctors.map((doc) => doc._id) } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .project<{ _id: ObjectId; doctorId: ObjectId; rating: number; feedback: string; createdAt: Date }>({
      doctorId: 1,
      rating: 1,
      feedback: 1,
      createdAt: 1,
    })
    .toArray();

  return reviews.flatMap((review) => {
    const doctor = doctorMap.get(String(review.doctorId));
    if (!doctor) return [];
    return [{
      id: String(review._id),
      rating: review.rating,
      feedback: review.feedback,
      createdAt: review.createdAt,
      doctorName: String(doctor.name),
      doctorSpecialty: String(doctor.specialty),
    }];
  });
}

/** Aggregated public homepage payload — ordered, eligibility-filtered, no private fields। */
export async function getPublicHomepage(db: Db) {
  const config = await getHomepageConfig(db);
  const [heroDoctors, featuredSpecialists, featuredFacilities, specialties, statistics, testimonials] =
    await Promise.all([
      resolveOrderedDoctors(db, config.heroDoctorIds),
      resolveOrderedDoctors(db, config.featuredSpecialistIds),
      resolveOrderedFacilities(db, config.featuredFacilityIds),
      listPublicSpecialties(db),
      getHomepageStatistics(db),
      listPublicTestimonials(db),
    ]);

  return {
    heroDoctors,
    featuredSpecialists,
    featuredFacilities,
    specialties,
    statistics,
    testimonials,
  };
}
