import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

import { DEPARTMENT_COLLECTION } from "./departments.js";

export const FACILITY_COLLECTION = "facilities";

// ───────────────────────────────────────────────
// Slug helper
// ───────────────────────────────────────────────

/**
 * Facility name থেকে URL-safe ASCII slug তৈরি করে।
 * uppercase → lowercase, non-alphanumeric ASCII → "-", consecutive "-" → একটি, trim।
 * Bangla বা অন্য non-ASCII-only name → empty string ফেরত দেয়।
 * Caller (route handler) প্রয়োজনে ObjectId-based fallback ব্যবহার করবে।
 */
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

// ───────────────────────────────────────────────
// Document type
// ───────────────────────────────────────────────

export type FacilityType = "hospital" | "clinic" | "diagnostic_center";

export interface FacilityDocument extends Document {
  _id: ObjectId;
  name: string;
  slug: string;
  type: FacilityType;
  description?: string;
  address: string;
  city: string;
  phone?: string;
  email?: string;
  website?: string;
  logoUrl?: string;
  imageUrl?: string;
  departmentIds: ObjectId[];
  status: "active" | "suspended";
  createdBy: ObjectId;
  updatedBy: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

// ───────────────────────────────────────────────
// Zod schemas
// ───────────────────────────────────────────────

/**
 * Facility তৈরির সময় client input যাচাই করে।
 * slug, audit fields ও timestamps server-side তৈরি হয়; client পাঠাতে পারবে না।
 */
export const createFacilitySchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    type: z.enum(["hospital", "clinic", "diagnostic_center"]),
    description: z.string().trim().max(1000).optional(),
    address: z.string().trim().min(5).max(300),
    city: z.string().trim().min(2).max(80),
    phone: z.string().trim().max(30).optional(),
    email: z.email().optional(),
    website: z.url().max(300).optional(),
    logoUrl: z.url().max(500).optional(),
    imageUrl: z.url().max(500).optional(),
    // Client string[] পাঠায়; server ObjectId-এ রূপান্তর ও DB-এ validate করে।
    departmentIds: z
      .array(z.string().trim())
      .max(20)
      .default([])
      .refine((ids) => ids.every((id) => ObjectId.isValid(id)), {
        message: "All department IDs must be valid ObjectId values.",
      }),
  })
  .strict();

/**
 * Partial profile update — name, type, slug পরিবর্তন হয় না।
 * কমপক্ষে একটি field দিতে হবে।
 */
export const updateFacilitySchema = z
  .object({
    description: z.string().trim().max(1000).optional(),
    address: z.string().trim().min(5).max(300).optional(),
    city: z.string().trim().min(2).max(80).optional(),
    phone: z.string().trim().max(30).optional(),
    email: z.email().optional(),
    website: z.url().max(300).optional(),
    imageUrl: z.url().max(500).optional(),
    logoUrl: z.url().max(500).optional(),
    departmentIds: z
      .array(z.string().trim())
      .max(20)
      .optional()
      .refine(
        (ids) => ids === undefined || ids.every((id) => ObjectId.isValid(id)),
        { message: "All department IDs must be valid ObjectId values." },
      ),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one facility field is required.",
  });

/** Activate বা suspend করার জন্য — শুধু status field, strict। */
export const facilityStatusSchema = z
  .object({ status: z.enum(["active", "suspended"]) })
  .strict();

/** Paginated list query — search, type, city, status filter। */
export const facilityListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(100).optional(),
  type: z.enum(["hospital", "clinic", "diagnostic_center"]).optional(),
  city: z.string().trim().max(80).optional(),
  status: z.enum(["active", "suspended"]).optional(),
});

/** Public discovery query — শুধু active facility, allowlisted sort। */
export const publicFacilityQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  search: z.string().trim().max(100).optional(),
  type: z.enum(["hospital", "clinic", "diagnostic_center"]).optional(),
  city: z.string().trim().max(80).optional(),
  department: z.string().trim().max(80).optional(),
  sort: z.enum(["name_asc", "newest"]).default("name_asc"),
});

export function getPublicFacilitySort(sort: "name_asc" | "newest"): Record<string, 1 | -1> {
  return sort === "newest" ? { createdAt: -1, _id: -1 } : { name: 1, _id: 1 };
}

// ───────────────────────────────────────────────
// Serializer — public projection
// ───────────────────────────────────────────────

/**
 * DB document → API response shape。
 * ObjectId → string, audit ObjectId fields → string।
 * Private audit fields (createdBy, updatedBy) ভবিষ্যতে public projection-এ বাদ দেওয়া সহজ।
 */
export function serializeFacility(doc: FacilityDocument) {
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    type: doc.type,
    description: doc.description ?? null,
    address: doc.address,
    city: doc.city,
    phone: doc.phone ?? null,
    email: doc.email ?? null,
    website: doc.website ?? null,
    logoUrl: doc.logoUrl ?? null,
    imageUrl: doc.imageUrl ?? null,
    departmentIds: doc.departmentIds.map(String),
    status: doc.status,
    createdBy: String(doc.createdBy),
    updatedBy: String(doc.updatedBy),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Public projection — audit fields (createdBy/updatedBy) বাদ দেওয়া হয়। */
export function serializePublicFacility(doc: FacilityDocument) {
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    type: doc.type,
    description: doc.description ?? null,
    address: doc.address,
    city: doc.city,
    phone: doc.phone ?? null,
    email: doc.email ?? null,
    website: doc.website ?? null,
    imageUrl: doc.imageUrl ?? null,
    logoUrl: doc.logoUrl ?? null,
    departmentIds: doc.departmentIds.map(String),
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ───────────────────────────────────────────────
// Department ID validation (DB-backed)
// ───────────────────────────────────────────────

/**
 * Client-supplied department ID array-কে active department-এর বিপরীতে যাচাই করে।
 * Duplicate ID deduplicate করে; invalid বা inactive ID থাকলে সেগুলো ফেরত দেয়।
 */
export async function validateDepartmentIds(
  db: Db,
  ids: string[],
): Promise<{ valid: ObjectId[]; invalid: string[] }> {
  if (ids.length === 0) return { valid: [], invalid: [] };

  // Duplicate string ID deduplicate — একই ID দুবার পাঠালে একবারই DB-তে থাকবে।
  const uniqueIds = [...new Set(ids)];
  const objectIds = uniqueIds.map((id) => new ObjectId(id));
  const found = await db
    .collection(DEPARTMENT_COLLECTION)
    .find({ _id: { $in: objectIds }, active: true })
    .project({ _id: 1 })
    .toArray();

  const foundSet = new Set(found.map((doc) => String(doc._id)));
  const invalid = uniqueIds.filter((id) => !foundSet.has(id));
  const valid = objectIds.filter((oid) => foundSet.has(String(oid)));
  return { valid, invalid };
}

// ───────────────────────────────────────────────
// Index initialization — module-level singleton pattern
// ───────────────────────────────────────────────

let facilityIndexesPromise: Promise<void> | undefined;

/**
 * Facility collection-এর সব index একবারই তৈরি হয়।
 * Duplicate slug atomically ধরা যায় unique slug index দিয়ে।
 */
export function ensureFacilityIndexes(db: Db): Promise<void> {
  facilityIndexesPromise ??= Promise.all([
    // Unique slug — concurrent duplicate creation নিরাপদে ধরে।
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ slug: 1 }, { unique: true }),
    // Status + pagination
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ status: 1, _id: -1 }),
    // Type + status filter
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ type: 1, status: 1, _id: -1 }),
    // City + status filter
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ city: 1, status: 1, _id: -1 }),
    // Department lookup
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ departmentIds: 1 }),
    // Public discovery — active + type/city filter ও deterministic sort।
    db
      .collection(FACILITY_COLLECTION)
      .createIndex({ status: 1, type: 1, city: 1, name: 1, _id: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      // ব্যর্থ হলে promise reset করি যাতে পরের request আবার চেষ্টা করতে পারে।
      facilityIndexesPromise = undefined;
      throw error;
    });

  return facilityIndexesPromise;
}
