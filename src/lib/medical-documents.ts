import crypto from "node:crypto";
import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { isValidStorageKey } from "./medical-storage.js";

export const MEDICAL_DOCUMENT_COLLECTION = "medical_documents";
export const MEDICAL_DOCUMENT_SHARE_COLLECTION = "medical_document_shares";
export const MEDICAL_DOCUMENT_AUDIT_COLLECTION = "medical_document_audit";

export const MEDICAL_DOCUMENT_CATEGORIES = [
  "laboratory_report",
  "diagnostic_report",
  "xray",
  "mri",
  "ct_scan",
  "ultrasound",
  "prescription",
  "discharge_summary",
  "medical_certificate",
  "other",
] as const;

export type MedicalDocumentCategory = (typeof MEDICAL_DOCUMENT_CATEGORIES)[number];

export const MEDICAL_DOCUMENT_CATEGORY_LABELS: Record<MedicalDocumentCategory, string> = {
  laboratory_report: "Laboratory report",
  diagnostic_report: "Diagnostic report",
  xray: "X-ray",
  mri: "MRI",
  ct_scan: "CT scan",
  ultrasound: "Ultrasound",
  prescription: "Prescription",
  discharge_summary: "Discharge summary",
  medical_certificate: "Medical certificate",
  other: "Other medical document",
};

export type MedicalDocumentScanStatus =
  | "pending"
  | "clean"
  | "infected"
  | "scan_failed"
  | "scanner_unavailable"
  | "unscanned";

export type MedicalDocumentStatus = "active" | "quarantined" | "pending_deletion" | "deleted";

export interface MedicalDocumentDocument {
  _id: ObjectId;
  patientId: ObjectId;
  appointmentId: ObjectId | null;
  consultationId: ObjectId | null;
  uploadedBy: ObjectId;
  uploadedByRole: string;
  title: string;
  originalFilename: string;
  storageKey: string;
  storageProvider: "local" | "s3" | "r2";
  /** Immutable storage configuration reference — provider বদলালেও document accessible থাকে। */
  storageConfigId: ObjectId | null;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  category: MedicalDocumentCategory;
  description: string | null;
  scanStatus: MedicalDocumentScanStatus;
  scanDetail: string | null;
  status: MedicalDocumentStatus;
  deletedAt: Date | null;
  deletedBy: ObjectId | null;
  deletionReason: string | null;
  storageDeletedAt: Date | null;
  /** Multi-instance cleanup claim — একই document দুটি instance প্রসেস করে না। */
  cleanupClaimedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MedicalDocumentShareDocument {
  _id: ObjectId;
  documentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
  appointmentId: ObjectId | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedBy: ObjectId | null;
  createdBy: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface MedicalDocumentAuditDocument {
  _id: ObjectId;
  documentId: ObjectId | null;
  patientId: ObjectId | null;
  actorId: ObjectId | null;
  actorRole: string | null;
  action: string;
  outcome: "success" | "denied" | "failed";
  correlationId: string | null;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: Date;
}

// ───────────────────────────────────────────────
// File validation
// ───────────────────────────────────────────────

export const ALLOWED_MEDICAL_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type MedicalMimeType = (typeof ALLOWED_MEDICAL_MIME_TYPES)[number];

const EXTENSION_BY_MIME: Record<MedicalMimeType, string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
};

export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_PATIENT_BYTES = 200 * 1024 * 1024;
export const MAX_FILENAME_LENGTH = 200;

export class InvalidMedicalFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidMedicalFileError";
  }
}

/** Filename থেকে নিরাপদ extension (lowercase) — double-extension bypass প্রতিরোধে শেষ extension। */
export function extractExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const parts = base.split(".");
  if (parts.length < 2) return "";
  return parts[parts.length - 1].toLowerCase();
}

/** Filename যাচাই — path separator, control char, দৈর্ঘ্য। */
export function validateFilename(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed || trimmed.length > MAX_FILENAME_LENGTH) {
    throw new InvalidMedicalFileError("Filename is missing or too long.");
  }
  if (/[\\/\0\r\n]/.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new InvalidMedicalFileError("Filename contains unsafe characters.");
  }
  return trimmed;
}

/** Magic-byte signature যাচাই — MIME spoofing প্রতিরোধ। */
export function detectSignatureMimeType(data: Buffer): MedicalMimeType | null {
  if (data.length >= 5 && data.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/** Executable/active content শনাক্ত — স্পষ্টভাবে প্রত্যাখ্যানের জন্য। */
export function isDangerousContent(data: Buffer): boolean {
  if (data.length >= 2 && data[0] === 0x4d && data[1] === 0x5a) return true; // MZ (PE)
  if (data.length >= 4 && data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) {
    return true; // ELF
  }
  if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return true; // ZIP/Office archive
  }
  if (data.length >= 6 && data.subarray(0, 6).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]))) {
    return true; // RAR
  }
  if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))) {
    return true; // gzip
  }
  const head = data.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<svg")) {
    return true; // HTML/SVG
  }
  return false;
}

export interface ValidatedMedicalFile {
  mimeType: MedicalMimeType;
  extension: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * সম্পূর্ণ file validation — extension, declared MIME, actual signature, size, empty,
 * dangerous content। MIME ও signature মিলতে হবে এবং extension সেই MIME-এর হতে হবে।
 */
export function validateMedicalFile(params: {
  data: Buffer;
  filename: string;
  declaredMimeType: string;
  maxFileBytes: number;
}): ValidatedMedicalFile {
  const filename = validateFilename(params.filename);
  const { data } = params;

  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new InvalidMedicalFileError("File is empty.");
  }
  if (data.length > params.maxFileBytes) {
    throw new InvalidMedicalFileError("File exceeds the maximum allowed size.");
  }
  if (isDangerousContent(data)) {
    throw new InvalidMedicalFileError("Executable, archive, HTML or SVG content is not allowed.");
  }

  const declared = params.declaredMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_MEDICAL_MIME_TYPES.includes(declared as MedicalMimeType)) {
    throw new InvalidMedicalFileError("Only PDF, JPEG, PNG and WebP files are accepted.");
  }
  const declaredMime = declared as MedicalMimeType;

  const signatureMime = detectSignatureMimeType(data);
  if (!signatureMime) {
    throw new InvalidMedicalFileError("File content does not match a supported document type.");
  }
  if (signatureMime !== declaredMime) {
    throw new InvalidMedicalFileError("File content does not match the declared file type.");
  }

  const extension = extractExtension(filename);
  if (!EXTENSION_BY_MIME[declaredMime].includes(extension)) {
    throw new InvalidMedicalFileError("File extension does not match the file type.");
  }

  return {
    mimeType: declaredMime,
    extension,
    sha256: crypto.createHash("sha256").update(data).digest("hex"),
    sizeBytes: data.length,
  };
}

// ───────────────────────────────────────────────
// Schemas
// ───────────────────────────────────────────────

export const medicalDocumentMetadataSchema = z
  .object({
    title: z.string().trim().min(1).max(150),
    category: z.enum(MEDICAL_DOCUMENT_CATEGORIES),
    description: z.string().trim().max(500).optional(),
    appointmentId: z.string().trim().refine(ObjectId.isValid, "Invalid appointmentId.").optional(),
  })
  .strict();

export const medicalDocumentUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(150).optional(),
    category: z.enum(MEDICAL_DOCUMENT_CATEGORIES).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, { message: "At least one field is required." });

export const medicalDocumentShareSchema = z
  .object({
    doctorUserId: z.string().trim().refine(ObjectId.isValid, "Invalid doctorUserId."),
    appointmentId: z.string().trim().refine(ObjectId.isValid, "Invalid appointmentId.").optional(),
    expiresAt: z.coerce.date().optional(),
  })
  .strict();

export const medicalDocumentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  category: z.enum(MEDICAL_DOCUMENT_CATEGORIES).optional(),
  search: z.string().trim().max(100).optional(),
});

// ───────────────────────────────────────────────
// Serializers (storageKey কখনো expose হয় না)
// ───────────────────────────────────────────────

export function serializeMedicalDocument(doc: MedicalDocumentDocument) {
  return {
    id: String(doc._id),
    patientId: String(doc.patientId),
    appointmentId: doc.appointmentId ? String(doc.appointmentId) : null,
    consultationId: doc.consultationId ? String(doc.consultationId) : null,
    uploadedBy: String(doc.uploadedBy),
    uploadedByRole: doc.uploadedByRole,
    title: doc.title,
    originalFilename: doc.originalFilename,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    sha256: doc.sha256,
    category: doc.category,
    description: doc.description,
    scanStatus: doc.scanStatus,
    scanDetail: doc.scanDetail,
    status: doc.status,
    deletedAt: doc.deletedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeMedicalDocumentShare(doc: MedicalDocumentShareDocument) {
  return {
    id: String(doc._id),
    documentId: String(doc.documentId),
    doctorUserId: String(doc.doctorUserId),
    appointmentId: doc.appointmentId ? String(doc.appointmentId) : null,
    expiresAt: doc.expiresAt,
    revokedAt: doc.revokedAt,
    createdAt: doc.createdAt,
  };
}

export function serializeMedicalDocumentAudit(doc: MedicalDocumentAuditDocument) {
  return {
    id: String(doc._id),
    documentId: doc.documentId ? String(doc.documentId) : null,
    action: doc.action,
    outcome: doc.outcome,
    actorRole: doc.actorRole,
    metadata: doc.metadata,
    createdAt: doc.createdAt,
  };
}

// ───────────────────────────────────────────────
// Retention cleanup (idempotent)
// ───────────────────────────────────────────────

export interface CleanupResult {
  processed: number;
  deleted: number;
  failed: number;
  skipped: number;
}

export const MEDICAL_CLEANUP_LOCK_COLLECTION = "medical_document_cleanup_locks";

/**
 * Storage deletion যেসব document-এর জন্য ব্যর্থ হয়েছিল সেগুলো পুনরায় মুছি।
 * Idempotent — একই document একাধিকবার প্রসেস হলেও ক্ষতি নেই; কেবল DB-তে
 * সংরক্ষিত opaque storageKey মুছে ফেলা হয়, কখনো arbitrary path নয়।
 *
 * Multi-instance coordination: প্রতিটি document atomic claim (`findOneAndUpdate`
 * দিয়ে `cleanupClaimedAt` সেট) করে নেওয়া হয়, তাই দুটি instance একই document
 * একসঙ্গে প্রসেস করে না। Claim-এর TTL শেষ হলে অন্য instance পুনরায় চেষ্টা করতে পারে।
 */
export async function cleanupPendingMedicalDocumentDeletions(
  db: Db,
  storage: { delete(key: string): Promise<void> },
  limit = 50,
  options: { claimTtlMs?: number; now?: Date } = {},
): Promise<CleanupResult> {
  const collection = db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION);
  const now = options.now ?? new Date();
  const claimTtlMs = options.claimTtlMs ?? 5 * 60 * 1000;
  const claimExpiry = new Date(now.getTime() - claimTtlMs);

  const candidates = await collection
    .find({
      status: "pending_deletion",
      storageDeletedAt: null,
      $or: [
        { cleanupClaimedAt: null },
        { cleanupClaimedAt: { $exists: false } },
        { cleanupClaimedAt: { $lt: claimExpiry } },
      ],
    })
    .limit(limit)
    .toArray();

  let deleted = 0;
  let failed = 0;
  let skipped = 0;

  for (const document of candidates) {
    // Atomic claim — অন্য instance একই document নিলে claim ব্যর্থ হয়।
    const claimed = await collection.findOneAndUpdate(
      {
        _id: document._id,
        status: "pending_deletion",
        storageDeletedAt: null,
        $or: [
          { cleanupClaimedAt: null },
          { cleanupClaimedAt: { $exists: false } },
          { cleanupClaimedAt: { $lt: claimExpiry } },
        ],
      },
      { $set: { cleanupClaimedAt: now } },
      { returnDocument: "after" },
    );
    if (!claimed) {
      skipped += 1;
      continue;
    }

    if (!isValidStorageKey(document.storageKey)) {
      // অবৈধ key কখনো মোছা হয় না; claim ছেড়ে দিই যাতে পরের cycle-এ আবার দেখা যায়।
      await collection.updateOne(
        { _id: document._id },
        { $set: { cleanupClaimedAt: null, updatedAt: new Date() } },
      );
      failed += 1;
      continue;
    }
    try {
      await storage.delete(document.storageKey);
      await collection.updateOne(
        { _id: document._id, status: "pending_deletion" },
        {
          $set: {
            status: "deleted",
            storageDeletedAt: new Date(),
            cleanupClaimedAt: null,
            updatedAt: new Date(),
          },
        },
      );
      await db
        .collection("medical_document_quotas")
        .updateOne({ patientId: document.patientId }, { $inc: { usedBytes: -document.sizeBytes } });
      deleted += 1;
    } catch {
      // Claim ছেড়ে দিই যাতে পরের cycle-এ পুনরায় চেষ্টা হয়।
      await collection.updateOne(
        { _id: document._id },
        { $set: { cleanupClaimedAt: null, updatedAt: new Date() } },
      );
      failed += 1;
    }
  }

  return { processed: candidates.length, deleted, failed, skipped };
}

// ───────────────────────────────────────────────
// Indexes
// ───────────────────────────────────────────────

let documentIndexesPromise: Promise<void> | undefined;

/** শুধু test-এর জন্য index cache রিসেট — production-এ একই DB-তে cache ইচ্ছাকৃত। */
export function resetMedicalDocumentIndexesForTests(): void {
  documentIndexesPromise = undefined;
}

export function ensureMedicalDocumentIndexes(db: Db): Promise<void> {
  documentIndexesPromise ??= Promise.all([
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ patientId: 1, createdAt: -1 }),
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ patientId: 1, category: 1, createdAt: -1 }),
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ patientId: 1, status: 1 }),
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ appointmentId: 1 }),
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ storageKey: 1 }, { unique: true }),
    db
      .collection(MEDICAL_DOCUMENT_COLLECTION)
      .createIndex({ status: 1, storageDeletedAt: 1 }),
    db
      .collection(MEDICAL_DOCUMENT_SHARE_COLLECTION)
      .createIndex({ documentId: 1, doctorUserId: 1 }),
    db
      .collection(MEDICAL_DOCUMENT_SHARE_COLLECTION)
      .createIndex({ doctorUserId: 1, revokedAt: 1, expiresAt: 1 }),
    db
      .collection(MEDICAL_DOCUMENT_AUDIT_COLLECTION)
      .createIndex({ documentId: 1, createdAt: -1 }),
    db
      .collection(MEDICAL_DOCUMENT_AUDIT_COLLECTION)
      .createIndex({ patientId: 1, createdAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      documentIndexesPromise = undefined;
      throw error;
    });

  return documentIndexesPromise;
}
