import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

export const DIAGNOSTIC_SERVICE_COLLECTION = "diagnostic_services";
export const DIAGNOSTIC_BOOKING_COLLECTION = "diagnostic_bookings";

/** সমর্থিত diagnostic category — facility operator নির্বাচন করেন। */
export const DIAGNOSTIC_CATEGORIES = [
  "hematology",
  "biochemistry",
  "immunology",
  "microbiology",
  "radiology",
  "cardiology_diagnostics",
  "hormone_testing",
  "health_screening_package",
] as const;

export type DiagnosticCategory = (typeof DIAGNOSTIC_CATEGORIES)[number];

export const DIAGNOSTIC_CATEGORY_LABELS: Record<DiagnosticCategory, string> = {
  hematology: "Hematology",
  biochemistry: "Biochemistry",
  immunology: "Immunology",
  microbiology: "Microbiology",
  radiology: "Radiology",
  cardiology_diagnostics: "Cardiology Diagnostics",
  hormone_testing: "Hormone Testing",
  health_screening_package: "Health Screening Package",
};

/** Booking status — explicit transition তালিকা নিচে। */
export const DIAGNOSTIC_BOOKING_STATUSES = [
  "requested",
  "confirmed",
  "collection_scheduled",
  "sample_collected",
  "processing",
  "report_ready",
  "cancelled",
  "collection_failed",
] as const;

export type DiagnosticBookingStatus = (typeof DIAGNOSTIC_BOOKING_STATUSES)[number];

const ALLOWED_BOOKING_TRANSITIONS: Record<
  DiagnosticBookingStatus,
  readonly DiagnosticBookingStatus[]
> = {
  requested: ["confirmed", "cancelled"],
  confirmed: ["collection_scheduled", "cancelled"],
  collection_scheduled: ["sample_collected", "collection_failed", "cancelled"],
  sample_collected: ["processing"],
  processing: ["report_ready"],
  report_ready: [],
  cancelled: [],
  collection_failed: ["collection_scheduled", "cancelled"],
};

export function canTransitionDiagnosticBooking(
  from: unknown,
  to: DiagnosticBookingStatus,
): boolean {
  if (typeof from !== "string") return false;
  const allowed = ALLOWED_BOOKING_TRANSITIONS[from as DiagnosticBookingStatus];
  return Array.isArray(allowed) && allowed.includes(to);
}

/**
 * Diagnostic service schema — operator এই তথ্য দেন।
 * Preparation instructions ও turnaround facility-provided; আমরা কখনো নিজে generate করি না।
 */
export const diagnosticServiceSchema = z
  .object({
    name: z.string().trim().min(2).max(160),
    category: z.enum(DIAGNOSTIC_CATEGORIES),
    description: z.string().trim().max(1000).optional(),
    price: z.coerce.number().int().min(1).max(500_000),
    preparationInstructions: z.string().trim().max(1000).optional(),
    turnaroundHours: z.coerce.number().int().min(1).max(720).optional(),
    homeCollectionAvailable: z.boolean().default(false),
    homeCollectionCharge: z.coerce.number().int().min(0).max(50_000).optional(),
    isActive: z.boolean().default(true),
  })
  .strict()
  .refine(
    (data) => !data.homeCollectionAvailable || data.homeCollectionCharge !== undefined,
    { message: "Home collection charge is required when home collection is available.", path: ["homeCollectionCharge"] },
  );

export const diagnosticServiceUpdateSchema = z
  .object({
    name: z.string().trim().min(2).max(160).optional(),
    category: z.enum(DIAGNOSTIC_CATEGORIES).optional(),
    description: z.string().trim().max(1000).optional(),
    price: z.coerce.number().int().min(1).max(500_000).optional(),
    preparationInstructions: z.string().trim().max(1000).optional(),
    turnaroundHours: z.coerce.number().int().min(1).max(720).optional(),
    homeCollectionAvailable: z.boolean().optional(),
    homeCollectionCharge: z.coerce.number().int().min(0).max(50_000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field is required.",
  });

export const diagnosticServiceListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  category: z.enum(DIAGNOSTIC_CATEGORIES).optional(),
  facilityId: z.string().trim().refine(ObjectId.isValid, "Invalid facilityId.").optional(),
  search: z.string().trim().max(100).optional(),
  homeCollection: z.enum(["true", "false"]).optional(),
  sort: z.enum(["price_asc", "price_desc", "name_asc", "newest"]).default("newest"),
});

export const diagnosticBookingCreateSchema = z
  .object({
    serviceId: z.string().trim().refine(ObjectId.isValid, "Invalid serviceId."),
    localDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date."),
    start: z.string().trim().regex(/^\d{2}:\d{2}$/, "Invalid time."),
    collectionMode: z.enum(["facility_visit", "home_collection"]),
    collectionAddress: z.string().trim().min(10).max(300).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine(
    (data) => data.collectionMode !== "home_collection" || Boolean(data.collectionAddress),
    { message: "Collection address is required for home collection.", path: ["collectionAddress"] },
  );

export const diagnosticBookingStatusSchema = z
  .object({
    status: z.enum(DIAGNOSTIC_BOOKING_STATUSES),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const diagnosticBookingCancelSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export interface DiagnosticServiceDocument extends Document {
  _id: ObjectId;
  facilityId: ObjectId;
  name: string;
  category: DiagnosticCategory;
  description?: string;
  price: number;
  preparationInstructions?: string;
  turnaroundHours?: number;
  homeCollectionAvailable: boolean;
  homeCollectionCharge?: number;
  isActive: boolean;
  createdBy: ObjectId;
  updatedBy: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface DiagnosticBookingDocument extends Document {
  _id: ObjectId;
  reference: string;
  serviceId: ObjectId;
  facilityId: ObjectId;
  patientId: ObjectId;
  serviceName: string;
  category: DiagnosticCategory;
  facilityName: string;
  facilityAddress: string;
  facilityCity: string;
  price: number;
  collectionMode: "facility_visit" | "home_collection";
  collectionCharge: number;
  collectionAddress?: string;
  localDate: string;
  start: string;
  notes?: string;
  status: DiagnosticBookingStatus;
  reportDocumentId?: ObjectId;
  cancelledAt?: Date;
  cancellationReason?: string;
  statusHistory: Array<{ status: DiagnosticBookingStatus; at: Date; note?: string }>;
  createdAt: Date;
  updatedAt: Date;
}

export function generateDiagnosticReference(): string {
  return `PRC-DIA-${new ObjectId().toHexString().slice(-8).toUpperCase()}`;
}

/**
 * Booking-এর authoritative price হিসাব — client কখনো দাম দেয় না।
 * Home collection হলে charge যোগ হয় (service-এ নির্ধারিত)।
 */
export function computeDiagnosticBookingPrice(
  service: { price: unknown; homeCollectionAvailable?: unknown; homeCollectionCharge?: unknown },
  collectionMode: "facility_visit" | "home_collection",
): { price: number; collectionCharge: number; total: number } | null {
  const price = typeof service.price === "number" && Number.isFinite(service.price) ? service.price : null;
  if (price === null || price <= 0) return null;
  if (collectionMode === "home_collection") {
    if (service.homeCollectionAvailable !== true) return null;
    const charge =
      typeof service.homeCollectionCharge === "number" && Number.isFinite(service.homeCollectionCharge)
        ? service.homeCollectionCharge
        : null;
    if (charge === null || charge < 0) return null;
    return { price, collectionCharge: charge, total: price + charge };
  }
  return { price, collectionCharge: 0, total: price };
}

/** Home collection অনুমোদিত কি না — service ও mode দুটোই মিলতে হবে। */
export function isHomeCollectionEligible(
  service: { homeCollectionAvailable?: unknown; homeCollectionCharge?: unknown },
  collectionMode: "facility_visit" | "home_collection",
): boolean {
  if (collectionMode !== "home_collection") return true;
  return (
    service.homeCollectionAvailable === true &&
    typeof service.homeCollectionCharge === "number" &&
    Number.isFinite(service.homeCollectionCharge) &&
    service.homeCollectionCharge >= 0
  );
}

export function serializeDiagnosticService(doc: Record<string, unknown>) {
  return {
    id: String(doc._id),
    facilityId: String(doc.facilityId),
    name: doc.name,
    category: doc.category,
    categoryLabel: DIAGNOSTIC_CATEGORY_LABELS[doc.category as DiagnosticCategory] ?? doc.category,
    description: doc.description ?? null,
    price: doc.price,
    preparationInstructions: doc.preparationInstructions ?? null,
    turnaroundHours: doc.turnaroundHours ?? null,
    homeCollectionAvailable: doc.homeCollectionAvailable === true,
    homeCollectionCharge: doc.homeCollectionCharge ?? null,
    isActive: doc.isActive !== false,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeDiagnosticBooking(doc: Record<string, unknown>) {
  return {
    id: String(doc._id),
    reference: doc.reference,
    serviceId: String(doc.serviceId),
    facilityId: String(doc.facilityId),
    patientId: String(doc.patientId),
    serviceName: doc.serviceName,
    category: doc.category,
    facilityName: doc.facilityName,
    facilityAddress: doc.facilityAddress,
    facilityCity: doc.facilityCity,
    price: doc.price,
    collectionMode: doc.collectionMode,
    collectionCharge: doc.collectionCharge,
    collectionAddress: doc.collectionAddress ?? null,
    localDate: doc.localDate,
    start: doc.start,
    notes: doc.notes ?? null,
    status: doc.status,
    reportDocumentId: doc.reportDocumentId ? String(doc.reportDocumentId) : null,
    cancelledAt: doc.cancelledAt ?? null,
    cancellationReason: doc.cancellationReason ?? null,
    statusHistory: Array.isArray(doc.statusHistory) ? doc.statusHistory : [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

let diagnosticIndexesPromise: Promise<void> | undefined;

export function ensureDiagnosticIndexes(db: Db): Promise<void> {
  diagnosticIndexesPromise ??= Promise.all([
    db
      .collection(DIAGNOSTIC_SERVICE_COLLECTION)
      .createIndex({ facilityId: 1, isActive: 1, category: 1 }),
    db.collection(DIAGNOSTIC_SERVICE_COLLECTION).createIndex({ name: 1 }),
    db
      .collection(DIAGNOSTIC_BOOKING_COLLECTION)
      .createIndex({ reference: 1 }, { unique: true }),
    db
      .collection(DIAGNOSTIC_BOOKING_COLLECTION)
      .createIndex({ patientId: 1, createdAt: -1 }),
    db
      .collection(DIAGNOSTIC_BOOKING_COLLECTION)
      .createIndex({ facilityId: 1, status: 1, localDate: 1 }),
    // Duplicate booking protection — একই patient একই service-এ একই slot-এ দুবার বুক করতে পারবে না।
    db.collection(DIAGNOSTIC_BOOKING_COLLECTION).createIndex(
      { patientId: 1, serviceId: 1, localDate: 1, start: 1 },
      {
        unique: true,
        partialFilterExpression: { status: { $in: ["requested", "confirmed", "collection_scheduled"] } },
        name: "one_active_diagnostic_booking_per_slot",
      },
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      diagnosticIndexesPromise = undefined;
      throw error;
    });

  return diagnosticIndexesPromise;
}
