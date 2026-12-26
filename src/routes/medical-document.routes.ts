import crypto from "node:crypto";
import express, { Router, type ErrorRequestHandler, type RequestHandler } from "express";
import { ObjectId, type Db } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getMedicalStorageConfig, isProductionEnvironment } from "../config/env.js";
import { APPOINTMENT_COLLECTION, ensureAppointmentIndexes } from "../lib/appointments.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PATIENT_BYTES,
  InvalidMedicalFileError,
  MEDICAL_DOCUMENT_AUDIT_COLLECTION,
  MEDICAL_DOCUMENT_COLLECTION,
  MEDICAL_DOCUMENT_SHARE_COLLECTION,
  ensureMedicalDocumentIndexes,
  medicalDocumentListQuerySchema,
  medicalDocumentMetadataSchema,
  medicalDocumentShareSchema,
  medicalDocumentUpdateSchema,
  serializeMedicalDocument,
  serializeMedicalDocumentAudit,
  serializeMedicalDocumentShare,
  validateMedicalFile,
  type MedicalDocumentAuditDocument,
  type MedicalDocumentDocument,
  type MedicalDocumentShareDocument,
} from "../lib/medical-documents.js";
import { getScannerHealth, scanMedicalDocument } from "../lib/medical-scanner.js";
import {
  MedicalStorageConfigError,
  MedicalStorageUnavailableError,
  generateStorageKey,
  getMedicalStorage,
} from "../lib/medical-storage.js";
import {
  StorageConfigInUseError,
  StorageConfigNotFoundError,
  StorageConfigValidationError,
  countDocumentsUsingConfig,
  createStorageConfig,
  deleteStorageConfig,
  getActiveStorage,
  getDefaultStorageConfig,
  getEnvironmentStorageHealth,
  getStorageUsage,
  resolveStorageForDocument,
  setDefaultStorageConfig,
  testStorageConnection,
  updateStorageConfig,
} from "../lib/medical-storage-service.js";
import {
  MEDICAL_STORAGE_AUDIT_COLLECTION,
  MEDICAL_STORAGE_CONFIG_COLLECTION,
  UnsafeStorageEndpointError,
  ensureStorageConfigIndexes,
  serializeStorageAudit,
  serializeStorageConfig,
  storageConfigInputSchema,
  storageConfigUpdateSchema,
  storagePolicySchema,
  type MedicalStorageAuditDocument,
  type MedicalStorageConfigDocument,
} from "../lib/medical-storage-config.js";
import { isSecretPersistenceAvailable } from "../lib/medical-config-crypto.js";
import { medicalDocumentUploadRateLimit } from "../lib/medical-document-rate-limit.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

type ConnectionProvider = () => Promise<{ db: Db }>;

let connectionProvider: ConnectionProvider = getMongoConnection;
let authOverride: RequestHandler | null = null;

/** শুধু test-এর জন্য connection provider override — production-এ কখনো ব্যবহার হয় না। */
export function setMedicalDocumentConnectionForTests(provider: ConnectionProvider | null): void {
  connectionProvider = provider ?? getMongoConnection;
}

/** শুধু test-এর জন্য auth middleware override — production-এ কখনো ব্যবহার হয় না। */
export function setMedicalDocumentAuthForTests(middleware: RequestHandler | null): void {
  authOverride = middleware;
}

/**
 * Route registration-এর সময় capture না হয়ে প্রতি request-এ delegate করে,
 * যাতে test-এ auth override কার্যকর হয়। Production-এ সবসময় requireAuth চলে।
 */
const authMiddleware: RequestHandler = (request, response, next) => {
  if (authOverride) {
    authOverride(request, response, next);
    return;
  }
  void requireAuth(request, response, next);
};

const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

function correlationId(request: express.Request): string {
  const header = request.get("X-Request-Id");
  return header && header.length <= 64 ? header : crypto.randomUUID();
}

async function writeAudit(
  db: Db,
  entry: {
    documentId: ObjectId | null;
    patientId: ObjectId | null;
    actorId: ObjectId | null;
    actorRole: string | null;
    action: string;
    outcome: "success" | "denied" | "failed";
    correlationId: string | null;
    metadata?: Record<string, string | number | boolean | null>;
  },
): Promise<void> {
  try {
    await db.collection<MedicalDocumentAuditDocument>(MEDICAL_DOCUMENT_AUDIT_COLLECTION).insertOne({
      _id: new ObjectId(),
      documentId: entry.documentId,
      patientId: entry.patientId,
      actorId: entry.actorId,
      actorRole: entry.actorRole,
      action: entry.action,
      outcome: entry.outcome,
      correlationId: entry.correlationId,
      metadata: entry.metadata ?? {},
      createdAt: new Date(),
    });
  } catch {
    // Audit write ব্যর্থ হলেও মূল request ভাঙে না; log-এ sensitive কিছু যায় না।
    console.warn("Medical document audit write failed.");
  }
}

function maxFileBytes(): number {
  return getMedicalStorageConfig().MEDICAL_MAX_FILE_BYTES ?? DEFAULT_MAX_FILE_BYTES;
}

function maxPatientBytes(): number {
  return getMedicalStorageConfig().MEDICAL_MAX_PATIENT_BYTES ?? DEFAULT_MAX_PATIENT_BYTES;
}

/**
 * Admin-নির্ধারিত storage policy (DB) থেকে limit পড়ি; না থাকলে env default।
 * Policy DB-তে থাকলে সেটিই authoritative — env শুধু fallback।
 */
async function resolveStorageLimits(db: Db): Promise<{
  maxFileBytes: number;
  maxPatientBytes: number;
}> {
  const policy = await db
    .collection("medical_storage_policy")
    .findOne({ _id: "default" as unknown as ObjectId });
  return {
    maxFileBytes:
      typeof policy?.maxFileBytes === "number" ? policy.maxFileBytes : maxFileBytes(),
    maxPatientBytes:
      typeof policy?.maxPatientBytes === "number" ? policy.maxPatientBytes : maxPatientBytes(),
  };
}

/** Upload body parser — limit config থেকে প্রতি request-এ নির্ধারিত হয়। */
const medicalDocumentBodyParser: RequestHandler = (request, response, next) => {
  const parser = express.raw({ type: "*/*", limit: maxFileBytes() });
  parser(request, response, next);
};

/** Body limit অতিক্রম করলে 413, অন্যথায় পরের error handler-এ পাঠাই। */
const medicalDocumentBodyErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.too.large"
  ) {
    response.status(413).json({ success: false, message: "File exceeds the maximum allowed size." });
    return;
  }
  next(error);
};

/** Doctor-এর active approved account যাচাই। */
async function isEligibleDoctorUser(db: Db, doctorUserId: ObjectId): Promise<boolean> {
  const doctor = await db.collection(DOCTOR_COLLECTION).findOne(
    { userId: doctorUserId, verificationStatus: "approved", verifiedBadge: true },
    { projection: { _id: 1 } },
  );
  if (!doctor) return false;
  const account = await db.collection("user").findOne(
    { _id: doctorUserId },
    { projection: { role: 1, accountStatus: 1 } },
  );
  if (!account) return false;
  // Operator কখনো clinical document-এর eligible recipient নয়।
  if (account.role !== "doctor") return false;
  return account.accountStatus === "active" || account.accountStatus === undefined;
}

/**
 * Doctor-এর একটি document-এ access আছে কিনা — প্রতিটি request-এ live যাচাই।
 * শর্ত: active share (revoked নয়, expired নয়) + doctor eligible + appointment relationship
 * (share-এ appointmentId থাকলে সেই appointment-এ doctor assigned হতে হবে)।
 */
async function doctorHasDocumentAccess(
  db: Db,
  document: MedicalDocumentDocument,
  doctorUserId: ObjectId,
): Promise<boolean> {
  if (document.status !== "active" || document.scanStatus !== "clean") return false;
  if (!(await isEligibleDoctorUser(db, doctorUserId))) return false;

  const now = new Date();
  const shares = await db
    .collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION)
    .find({
      documentId: document._id,
      doctorUserId,
      revokedAt: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
    .toArray();
  if (shares.length === 0) return false;

  for (const share of shares) {
    if (!share.appointmentId) return true;
    // Appointment-scoped consent: share-এর appointment এখনো active (confirmed/in_progress)
    // হতে হবে — completed/cancelled appointment-এর share দিয়ে direct preview/download নয়।
    const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
      {
        _id: share.appointmentId,
        patientId: document.patientId,
        doctorUserId,
        status: { $in: ["confirmed", "in_progress"] },
      },
      { projection: { _id: 1 } },
    );
    if (appointment) return true;
  }
  return false;
}

/** Document retrieval authorization — patient owner অথবা authorized doctor। */
async function authorizeDocumentRead(
  db: Db,
  document: MedicalDocumentDocument,
  actor: { id: string; role: string },
): Promise<{ allowed: boolean; reason: string }> {
  if (!ObjectId.isValid(actor.id)) return { allowed: false, reason: "Authentication required." };
  const actorId = new ObjectId(actor.id);

  if (actor.role === "user") {
    if (!document.patientId.equals(actorId)) {
      return { allowed: false, reason: "Access denied." };
    }
    return { allowed: true, reason: "" };
  }
  // শুধু doctor role-ই share করা document পড়তে পারে; operator ও admin কখনো নয়।
  if (actor.role === "doctor") {
    if (await doctorHasDocumentAccess(db, document, actorId)) {
      return { allowed: true, reason: "" };
    }
    return { allowed: false, reason: "Access denied." };
  }
  // Operator, admin ও অন্য কোনো role clinical document-এ unrestricted access পায় না।
  return { allowed: false, reason: "Access denied." };
}

// ───────────────────────────────────────────────
// Patient: upload
// ───────────────────────────────────────────────

router.post(
  "/",
  privateNoStore,
  authMiddleware,
  requireRole("user"),
  medicalDocumentUploadRateLimit,
  medicalDocumentBodyParser,
  medicalDocumentBodyErrorHandler,
  async (request: express.Request, response: express.Response, next: express.NextFunction) => {
    const cid = correlationId(request);
    const actorIdStr = request.authUser?.id;
    const actorId = actorIdStr && ObjectId.isValid(actorIdStr) ? new ObjectId(actorIdStr) : null;
    let storedKey: string | null = null;
    let storage: ReturnType<typeof getMedicalStorage> | null = null;

    try {
      if (!actorId) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const metadata = medicalDocumentMetadataSchema.safeParse({
        title: request.get("X-Document-Title"),
        category: request.get("X-Document-Category"),
        description: request.get("X-Document-Description") || undefined,
        appointmentId: request.get("X-Document-Appointment-Id") || undefined,
      });
      if (!metadata.success) {
        response.status(400).json({
          success: false,
          message: metadata.error.issues[0]?.message ?? "Invalid document metadata.",
        });
        return;
      }

      const filename = request.get("X-Document-Filename") ?? "";
      const declaredMime = request.get("Content-Type") ?? "";
      const data = request.body;

      const { db } = await connectionProvider();
      await Promise.all([ensureMedicalDocumentIndexes(db), ensureAppointmentIndexes(db)]);
      const limits = await resolveStorageLimits(db);

      let validated;
      try {
        validated = validateMedicalFile({
          data: Buffer.isBuffer(data) ? data : Buffer.alloc(0),
          filename,
          declaredMimeType: declaredMime,
          maxFileBytes: limits.maxFileBytes,
        });
      } catch (error) {
        if (error instanceof InvalidMedicalFileError) {
          response.status(400).json({ success: false, message: error.message });
          return;
        }
        throw error;
      }

      // Appointment ownership যাচাই — অন্য patient-এর appointment-এ associate করা যাবে না।
      let appointmentId: ObjectId | null = null;
      if (metadata.data.appointmentId) {
        appointmentId = new ObjectId(metadata.data.appointmentId);
        const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
          { _id: appointmentId, patientId: actorId },
          { projection: { _id: 1 } },
        );
        if (!appointment) {
          await writeAudit(db, {
            documentId: null,
            patientId: actorId,
            actorId,
            actorRole: "user",
            action: "upload",
            outcome: "denied",
            correlationId: cid,
            metadata: { reason: "appointment_not_owned" },
          });
          response.status(403).json({ success: false, message: "Appointment not found for this patient." });
          return;
        }
      }

      // Quota enforcement — atomic conditional increment।
      // `$expr` filter-এর কারণে quota ছাড়ালে update-ই হয় না, তাই concurrent
      // দুটি upload একসঙ্গে limit পার করতে পারে না এবং rollback-এর দরকার হয় না।
      const quotaCollection = db.collection("medical_document_quotas");
      const limit = limits.maxPatientBytes;
      const quotaResult = await quotaCollection.findOneAndUpdate(
        {
          patientId: actorId,
          $expr: {
            $lte: [{ $add: [{ $ifNull: ["$usedBytes", 0] }, validated.sizeBytes] }, limit],
          },
        },
        [
          {
            $set: {
              patientId: actorId,
              usedBytes: { $add: [{ $ifNull: ["$usedBytes", 0] }, validated.sizeBytes] },
              updatedAt: new Date(),
            },
          },
        ],
        { upsert: true, returnDocument: "after" },
      );
      if (!quotaResult) {
        response.status(413).json({
          success: false,
          message: "Patient storage quota exceeded.",
        });
        return;
      }

      // Storage-এ লিখি — active DB configuration (থাকলে) নাহলে env fallback।
      let activeConfigId: ObjectId | null = null;
      try {
        const active = await getActiveStorage(db);
        storage = active.storage;
        activeConfigId = active.configId;
      } catch (error) {
        await quotaCollection.updateOne(
          { patientId: actorId },
          { $inc: { usedBytes: -validated.sizeBytes } },
        );
        if (error instanceof MedicalStorageConfigError) {
          response.status(503).json({ success: false, message: "Medical document storage is not configured." });
          return;
        }
        throw error;
      }

      const storageKey = generateStorageKey();
      try {
        await storage.put(storageKey, data as Buffer, validated.mimeType);
        storedKey = storageKey;
      } catch (error) {
        await quotaCollection.updateOne(
          { patientId: actorId },
          { $inc: { usedBytes: -validated.sizeBytes } },
        );
        if (
          error instanceof MedicalStorageUnavailableError ||
          error instanceof MedicalStorageConfigError
        ) {
          response.status(503).json({ success: false, message: "Medical document storage is unavailable." });
          return;
        }
        throw error;
      }

      // Malware scan — quarantine অবস্থায় রাখি যতক্ষণ scan সফল না হয়।
      const scan = await scanMedicalDocument(data as Buffer);
      let scanStatus: MedicalDocumentDocument["scanStatus"];
      let scanDetail: string | null = null;
      let status: MedicalDocumentDocument["status"] = "quarantined";

      if (scan.status === "clean") {
        scanStatus = "clean";
        status = "active";
      } else if (scan.status === "infected") {
        scanStatus = "infected";
        scanDetail = scan.signature;
      } else if (scan.status === "unscanned") {
        scanStatus = "unscanned";
        scanDetail = scan.reason;
        // Dev bypass-এ unscanned document active নয় — quarantine-এ থাকে।
        status = "quarantined";
      } else if (scan.status === "scanner_unavailable") {
        scanStatus = "scanner_unavailable";
        scanDetail = scan.reason;
      } else {
        scanStatus = "scan_failed";
        scanDetail = scan.reason;
      }

      // Production-এ scanner unavailable/failed হলে fail closed — upload প্রত্যাখ্যান ও cleanup।
      if (
        isProductionEnvironment() &&
        (scanStatus === "scanner_unavailable" || scanStatus === "scan_failed")
      ) {
        try {
          await storage.delete(storageKey);
        } catch {
          console.warn("Medical document storage cleanup failed after scanner failure.");
        }
        await db
          .collection("medical_document_quotas")
          .updateOne({ patientId: actorId }, { $inc: { usedBytes: -validated.sizeBytes } });
        await writeAudit(db, {
          documentId: null,
          patientId: actorId,
          actorId,
          actorRole: "user",
          action: "scan_result",
          outcome: "failed",
          correlationId: cid,
          metadata: { scanStatus },
        });
        response.status(503).json({
          success: false,
          message: "Malware scanning is unavailable. Upload rejected.",
        });
        return;
      }

      const now = new Date();
      const doc: MedicalDocumentDocument = {
        _id: new ObjectId(),
        patientId: actorId,
        appointmentId,
        consultationId: null,
        uploadedBy: actorId,
        uploadedByRole: "user",
        title: metadata.data.title,
        originalFilename: filename.trim(),
        storageKey,
        storageProvider: storage.provider,
        storageConfigId: activeConfigId,
        mimeType: validated.mimeType,
        sizeBytes: validated.sizeBytes,
        sha256: validated.sha256,
        category: metadata.data.category,
        description: metadata.data.description ?? null,
        scanStatus,
        scanDetail,
        status,
        deletedAt: null,
        deletedBy: null,
        deletionReason: null,
        storageDeletedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION).insertOne(doc);
      } catch (error) {
        // DB insert ব্যর্থ — storage object ও quota rollback করি (orphan নয়)।
        try {
          await storage.delete(storageKey);
        } catch {
          console.warn("Medical document storage cleanup failed after DB error.");
        }
        await quotaCollection.updateOne(
          { patientId: actorId },
          { $inc: { usedBytes: -validated.sizeBytes } },
        );
        throw error;
      }

      await writeAudit(db, {
        documentId: doc._id,
        patientId: actorId,
        actorId,
        actorRole: "user",
        action: "upload",
        outcome: "success",
        correlationId: cid,
        metadata: { category: doc.category, scanStatus: doc.scanStatus, sizeBytes: doc.sizeBytes },
      });
      await writeAudit(db, {
        documentId: doc._id,
        patientId: actorId,
        actorId,
        actorRole: "user",
        action: "scan_result",
        outcome: scanStatus === "clean" ? "success" : "failed",
        correlationId: cid,
        metadata: { scanStatus },
      });

      response.status(201).json({ success: true, data: serializeMedicalDocument(doc) });
    } catch (error) {
      // অপ্রত্যাশিত ব্যর্থতায় stored object cleanup।
      if (storedKey && storage) {
        try {
          await storage.delete(storedKey);
        } catch {
          console.warn("Medical document storage cleanup failed.");
        }
      }
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Patient: list, detail, update, delete
// ───────────────────────────────────────────────

router.get("/", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const parsed = medicalDocumentListQuerySchema.safeParse(request.query);
    const actorIdStr = request.authUser?.id;
    if (!parsed.success || !actorIdStr || !ObjectId.isValid(actorIdStr)) {
      response.status(400).json({ success: false, message: "Invalid document query." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const filter: Record<string, unknown> = { patientId, status: { $ne: "deleted" } };
    if (parsed.data.category) filter.category = parsed.data.category;
    if (parsed.data.search) {
      filter.title = { $regex: parsed.data.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    }

    const collection = db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION);
    const [items, total] = await Promise.all([
      collection
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((parsed.data.page - 1) * parsed.data.limit)
        .limit(parsed.data.limit)
        .toArray(),
      collection.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map(serializeMedicalDocument),
      total,
      page: parsed.data.page,
      limit: parsed.data.limit,
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:id", privateNoStore, authMiddleware, async (request, response, next) => {
  try {
    const id = request.params.id;
    const actor = request.authUser;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !actor) {
      response.status(400).json({ success: false, message: "Invalid document ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const document = await db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: new ObjectId(id) });
    if (!document || document.status === "deleted") {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const access = await authorizeDocumentRead(db, document, actor);
    if (!access.allowed) {
      await writeAudit(db, {
        documentId: document._id,
        patientId: document.patientId,
        actorId: ObjectId.isValid(actor.id) ? new ObjectId(actor.id) : null,
        actorRole: actor.role,
        action: "preview",
        outcome: "denied",
        correlationId: correlationId(request),
      });
      response.status(403).json({ success: false, message: access.reason });
      return;
    }

    response.json({ success: true, data: serializeMedicalDocument(document) });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = medicalDocumentUpdateSchema.safeParse(request.body);
    const actorIdStr = request.authUser?.id;
    if (
      typeof id !== "string" ||
      !ObjectId.isValid(id) ||
      !parsed.success ||
      !actorIdStr ||
      !ObjectId.isValid(actorIdStr)
    ) {
      response.status(400).json({ success: false, message: "Invalid document update." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const collection = db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION);
    const existing = await collection.findOne({
      _id: new ObjectId(id),
      patientId,
      status: { $ne: "deleted" },
    });
    if (!existing) {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.title !== undefined) update.title = parsed.data.title;
    if (parsed.data.category !== undefined) update.category = parsed.data.category;
    if (parsed.data.description !== undefined) update.description = parsed.data.description;

    const updated = await collection.findOneAndUpdate(
      { _id: existing._id, patientId },
      { $set: update },
      { returnDocument: "after" },
    );

    await writeAudit(db, {
      documentId: existing._id,
      patientId,
      actorId: patientId,
      actorRole: "user",
      action: "metadata_update",
      outcome: "success",
      correlationId: correlationId(request),
    });

    response.json({ success: true, data: updated ? serializeMedicalDocument(updated) : null });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const actorIdStr = request.authUser?.id;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !actorIdStr || !ObjectId.isValid(actorIdStr)) {
      response.status(400).json({ success: false, message: "Invalid document ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const collection = db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION);
    const existing = await collection.findOne({ _id: new ObjectId(id), patientId });
    if (!existing || existing.status === "deleted") {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const now = new Date();
    // Access সঙ্গে সঙ্গে revoke — status pending_deletion, share গুলো revoke।
    await collection.updateOne(
      { _id: existing._id, patientId },
      {
        $set: {
          status: "pending_deletion",
          deletedAt: now,
          deletedBy: patientId,
          deletionReason: "Deleted by patient",
          updatedAt: now,
        },
      },
    );
    await db
      .collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION)
      .updateMany(
        { documentId: existing._id, revokedAt: null },
        { $set: { revokedAt: now, revokedBy: patientId, updatedAt: now } },
      );

    // Storage deletion চেষ্টা — document-এর নিজের configuration ব্যবহার করি।
    try {
      const storage = await resolveStorageForDocument(db, existing);
      await storage.delete(existing.storageKey);
      await collection.updateOne(
        { _id: existing._id },
        { $set: { status: "deleted", storageDeletedAt: new Date(), updatedAt: new Date() } },
      );
      await db
        .collection("medical_document_quotas")
        .updateOne({ patientId }, { $inc: { usedBytes: -existing.sizeBytes } });
    } catch {
      // Storage deletion ব্যর্থ — retryable cleanup state।
      console.warn("Medical document storage deletion deferred for cleanup.");
    }

    await writeAudit(db, {
      documentId: existing._id,
      patientId,
      actorId: patientId,
      actorRole: "user",
      action: "delete",
      outcome: "success",
      correlationId: correlationId(request),
    });

    response.json({ success: true, id });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Secure preview / download (streaming)
// ───────────────────────────────────────────────

async function serveDocument(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction,
  disposition: "inline" | "attachment",
): Promise<void> {
  try {
    const id = request.params.id;
    const actor = request.authUser;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !actor) {
      response.status(400).json({ success: false, message: "Invalid document ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const document = await db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: new ObjectId(id) });
    if (!document || document.status === "deleted") {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const access = await authorizeDocumentRead(db, document, actor);
    if (!access.allowed) {
      await writeAudit(db, {
        documentId: document._id,
        patientId: document.patientId,
        actorId: ObjectId.isValid(actor.id) ? new ObjectId(actor.id) : null,
        actorRole: actor.role,
        action: disposition === "inline" ? "preview" : "download",
        outcome: "denied",
        correlationId: correlationId(request),
      });
      response.status(403).json({ success: false, message: access.reason });
      return;
    }

    // Quarantined/infected/unscanned কখনো serve হয় না।
    if (document.status !== "active" || document.scanStatus !== "clean") {
      await writeAudit(db, {
        documentId: document._id,
        patientId: document.patientId,
        actorId: ObjectId.isValid(actor.id) ? new ObjectId(actor.id) : null,
        actorRole: actor.role,
        action: disposition === "inline" ? "preview" : "download",
        outcome: "denied",
        correlationId: correlationId(request),
        metadata: { reason: "not_clean" },
      });
      response.status(409).json({
        success: false,
        message: "Document is not available until malware scanning completes successfully.",
      });
      return;
    }

    let storage;
    try {
      // Document-এর নিজের immutable configuration — provider বদলালেও accessible।
      storage = await resolveStorageForDocument(db, document);
    } catch {
      response.status(503).json({ success: false, message: "Medical document storage is unavailable." });
      return;
    }

    let stream;
    try {
      stream = await storage.getStream(document.storageKey);
    } catch {
      response.status(503).json({ success: false, message: "Medical document storage is unavailable." });
      return;
    }

    await writeAudit(db, {
      documentId: document._id,
      patientId: document.patientId,
      actorId: ObjectId.isValid(actor.id) ? new ObjectId(actor.id) : null,
      actorRole: actor.role,
      action: disposition === "inline" ? "preview" : "download",
      outcome: "success",
      correlationId: correlationId(request),
    });

    const safeName = document.originalFilename.replace(/[^A-Za-z0-9._-]/g, "_");
    response.status(200).set({
      "Content-Type": document.mimeType,
      "Content-Length": String(document.sizeBytes),
      "Content-Disposition": `${disposition}; filename="${safeName}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    stream.on("error", () => {
      if (!response.headersSent) {
        response.status(503).json({ success: false, message: "Document stream failed." });
      } else {
        response.destroy();
      }
    });
    stream.pipe(response);
  } catch (error) {
    next(error);
  }
}

router.get("/:id/preview", privateNoStore, authMiddleware, (request, response, next) => {
  void serveDocument(request, response, next, "inline");
});

router.get("/:id/download", privateNoStore, authMiddleware, (request, response, next) => {
  void serveDocument(request, response, next, "attachment");
});

// ───────────────────────────────────────────────
// Patient: sharing management
// ───────────────────────────────────────────────

router.get("/:id/shares", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const actorIdStr = request.authUser?.id;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !actorIdStr || !ObjectId.isValid(actorIdStr)) {
      response.status(400).json({ success: false, message: "Invalid document ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const document = await db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: new ObjectId(id), patientId });
    if (!document) {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const shares = await db
      .collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION)
      .find({ documentId: document._id })
      .sort({ createdAt: -1 })
      .toArray();

    response.json({ success: true, data: shares.map(serializeMedicalDocumentShare) });
  } catch (error) {
    next(error);
  }
});

router.post("/:id/shares", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = medicalDocumentShareSchema.safeParse(request.body);
    const actorIdStr = request.authUser?.id;
    if (
      typeof id !== "string" ||
      !ObjectId.isValid(id) ||
      !parsed.success ||
      !actorIdStr ||
      !ObjectId.isValid(actorIdStr)
    ) {
      response.status(400).json({ success: false, message: "Invalid share request." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const document = await db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: new ObjectId(id), patientId, status: "active" });
    if (!document) {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const doctorUserId = new ObjectId(parsed.data.doctorUserId);
    if (!(await isEligibleDoctorUser(db, doctorUserId))) {
      response.status(400).json({ success: false, message: "Selected doctor is not eligible." });
      return;
    }

    // Appointment relationship যাচাই — doctor এই patient-এর appointment-এ assigned হতে হবে।
    let appointmentId: ObjectId | null = null;
    if (parsed.data.appointmentId) {
      appointmentId = new ObjectId(parsed.data.appointmentId);
      const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
        {
          _id: appointmentId,
          patientId,
          doctorUserId,
          status: { $in: ["confirmed", "in_progress", "completed"] },
        },
        { projection: { _id: 1 } },
      );
      if (!appointment) {
        response.status(403).json({
          success: false,
          message: "Appointment does not link this patient and doctor.",
        });
        return;
      }
    } else {
      const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
        {
          patientId,
          doctorUserId,
          status: { $in: ["confirmed", "in_progress", "completed"] },
        },
        { projection: { _id: 1 } },
      );
      if (!appointment) {
        response.status(403).json({
          success: false,
          message: "Sharing requires an existing appointment with this doctor.",
        });
        return;
      }
    }

    const now = new Date();
    const share: MedicalDocumentShareDocument = {
      _id: new ObjectId(),
      documentId: document._id,
      patientId,
      doctorUserId,
      appointmentId,
      expiresAt: parsed.data.expiresAt ?? null,
      revokedAt: null,
      revokedBy: null,
      createdBy: patientId,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION).insertOne(share);

    await writeAudit(db, {
      documentId: document._id,
      patientId,
      actorId: patientId,
      actorRole: "user",
      action: "share",
      outcome: "success",
      correlationId: correlationId(request),
      metadata: { doctorUserId: String(doctorUserId) },
    });

    response.status(201).json({ success: true, data: serializeMedicalDocumentShare(share) });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id/shares/:shareId", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const { id, shareId } = request.params;
    const actorIdStr = request.authUser?.id;
    if (
      typeof id !== "string" ||
      typeof shareId !== "string" ||
      !ObjectId.isValid(id) ||
      !ObjectId.isValid(shareId) ||
      !actorIdStr ||
      !ObjectId.isValid(actorIdStr)
    ) {
      response.status(400).json({ success: false, message: "Invalid share ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const now = new Date();
    const result = await db
      .collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION)
      .updateOne(
        { _id: new ObjectId(shareId), documentId: new ObjectId(id), patientId, revokedAt: null },
        { $set: { revokedAt: now, revokedBy: patientId, updatedAt: now } },
      );
    if (result.matchedCount !== 1) {
      response.status(404).json({ success: false, message: "Share not found." });
      return;
    }

    await writeAudit(db, {
      documentId: new ObjectId(id),
      patientId,
      actorId: patientId,
      actorRole: "user",
      action: "revoke_access",
      outcome: "success",
      correlationId: correlationId(request),
    });

    response.json({ success: true, shareId });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Patient: access history (audit)
// ───────────────────────────────────────────────

router.get("/:id/audit", privateNoStore, authMiddleware, requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const actorIdStr = request.authUser?.id;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !actorIdStr || !ObjectId.isValid(actorIdStr)) {
      response.status(400).json({ success: false, message: "Invalid document ID." });
      return;
    }

    const { db } = await connectionProvider();
    await ensureMedicalDocumentIndexes(db);
    const patientId = new ObjectId(actorIdStr);
    const document = await db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: new ObjectId(id), patientId }, { projection: { _id: 1 } });
    if (!document) {
      response.status(404).json({ success: false, message: "Document not found." });
      return;
    }

    const entries = await db
      .collection<MedicalDocumentAuditDocument>(MEDICAL_DOCUMENT_AUDIT_COLLECTION)
      .find({ documentId: document._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();

    response.json({ success: true, data: entries.map(serializeMedicalDocumentAudit) });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Doctor: shared documents for a patient
// ───────────────────────────────────────────────

router.get(
  "/doctor/patients/:patientId",
  privateNoStore,
  authMiddleware,
  requireRole("doctor"),
  async (request, response, next) => {
    try {
      const patientIdParam = request.params.patientId;
      const appointmentIdParam = request.query.appointmentId;
      const actorIdStr = request.authUser?.id;
      if (
        typeof patientIdParam !== "string" ||
        !ObjectId.isValid(patientIdParam) ||
        typeof appointmentIdParam !== "string" ||
        !ObjectId.isValid(appointmentIdParam) ||
        !actorIdStr ||
        !ObjectId.isValid(actorIdStr)
      ) {
        response.status(400).json({ success: false, message: "Invalid document query." });
        return;
      }

      const { db } = await connectionProvider();
      await ensureMedicalDocumentIndexes(db);
      const patientId = new ObjectId(patientIdParam);
      const doctorUserId = new ObjectId(actorIdStr);

      // Active appointment relationship যাচাই — history endpoint-এর মতোই।
      const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
        {
          _id: new ObjectId(appointmentIdParam),
          patientId,
          doctorUserId,
          status: { $in: ["confirmed", "in_progress"] },
        },
        { projection: { _id: 1 } },
      );
      if (!appointment) {
        response.status(403).json({
          success: false,
          message: "An active appointment with this patient is required.",
        });
        return;
      }
      const activeAppointmentId = appointment._id as ObjectId;

      const now = new Date();
      const shares = await db
        .collection<MedicalDocumentShareDocument>(MEDICAL_DOCUMENT_SHARE_COLLECTION)
        .find({
          patientId,
          doctorUserId,
          revokedAt: null,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        })
        .toArray();

      // Appointment-scoped consent: share-এ appointmentId থাকলে সেটি এই active
      // appointment-ই হতে হবে; নাহলে অন্য appointment-এর share এখানে দেখানো যাবে না।
      const scopedShares = shares.filter(
        (share) => !share.appointmentId || share.appointmentId.equals(activeAppointmentId),
      );
      const documentIds = Array.from(new Set(scopedShares.map((share) => String(share.documentId)))).map(
        (value) => new ObjectId(value),
      );
      if (documentIds.length === 0) {
        response.json({ success: true, data: [] });
        return;
      }

      const documents = await db
        .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
        .find({
          _id: { $in: documentIds },
          patientId,
          status: "active",
          scanStatus: "clean",
        })
        .sort({ createdAt: -1 })
        .toArray();

      response.json({ success: true, data: documents.map(serializeMedicalDocument) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Admin: storage settings (Phase 16B.4.2)
// ───────────────────────────────────────────────

/** Admin storage routes-এর জন্য actor id। */
function adminActorId(request: express.Request): ObjectId | null {
  const id = request.authUser?.id;
  return id && ObjectId.isValid(id) ? new ObjectId(id) : null;
}

/** Recent authentication যাচাই — JWT `iat` 15 মিনিটের মধ্যে হতে হবে। */
function hasRecentAuthentication(request: express.Request): boolean {
  const issuedAt = request.authUser?.issuedAt;
  if (typeof issuedAt !== "number") return false;
  return Date.now() - issuedAt * 1000 <= 15 * 60 * 1000;
}

const recentAuthRequired: RequestHandler = (request, response, next) => {
  if (!hasRecentAuthentication(request)) {
    response.status(403).json({
      success: false,
      message: "Recent authentication is required for this change. Please sign in again.",
    });
    return;
  }
  next();
};

router.get(
  "/admin/storage-health",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  async (_request, response, next) => {
    try {
      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const defaultConfig = await getDefaultStorageConfig(db);
      if (defaultConfig) {
        const { buildStorageFromConfig } = await import("../lib/medical-storage-service.js");
        const health = await buildStorageFromConfig(defaultConfig).healthCheck();
        response.status(health.ok ? 200 : 503).json({
          success: health.ok,
          data: {
            provider: defaultConfig.provider,
            configId: String(defaultConfig._id),
            ok: health.ok,
            reason: health.reason ?? null,
          },
        });
        return;
      }
      const envHealth = await getEnvironmentStorageHealth();
      response.status(envHealth.ok ? 200 : 503).json({
        success: envHealth.ok,
        data: { ...envHealth, configId: null },
      });
    } catch (error) {
      if (error instanceof MedicalStorageConfigError) {
        response.status(503).json({
          success: false,
          message: "Medical document storage is not configured.",
        });
        return;
      }
      next(error);
    }
  },
);

/** GET /admin/storage — overview: configs, usage, health, recent tests, audit। */
router.get(
  "/admin/storage",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  async (_request, response, next) => {
    try {
      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);

      const configs = await db
        .collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION)
        .find({})
        .sort({ isDefault: -1, createdAt: -1 })
        .toArray();

      const usage = await getStorageUsage(db);
      const envHealth = await getEnvironmentStorageHealth();
      const audit = await db
        .collection<MedicalStorageAuditDocument>(MEDICAL_STORAGE_AUDIT_COLLECTION)
        .find({})
        .sort({ createdAt: -1 })
        .limit(20)
        .toArray();

      const defaultConfig = configs.find((config) => config.isDefault) ?? null;
      const policy = await db
        .collection("medical_storage_policy")
        .findOne({ _id: "default" as unknown as ObjectId });
      const scannerHealth = await getScannerHealth();

      response.json({
        success: true,
        data: {
          configs: configs.map(serializeStorageConfig),
          defaultConfigId: defaultConfig ? String(defaultConfig._id) : null,
          usage,
          environmentHealth: envHealth,
          secretPersistenceAvailable: isSecretPersistenceAvailable(),
          scannerHealth,
          policy: {
            maxFileBytes: policy?.maxFileBytes ?? null,
            maxPatientBytes: policy?.maxPatientBytes ?? null,
          },
          audit: audit.map(serializeStorageAudit),
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

/** POST /admin/storage/configs — নতুন provider configuration। */
router.post(
  "/admin/storage/configs",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  recentAuthRequired,
  async (request, response, next) => {
    try {
      const parsed = storageConfigInputSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message ?? "Invalid storage configuration.",
        });
        return;
      }

      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const created = await createStorageConfig(db, parsed.data, adminActorId(request));
      response.status(201).json({ success: true, data: serializeStorageConfig(created) });
    } catch (error) {
      if (error instanceof StorageConfigValidationError || error instanceof UnsafeStorageEndpointError) {
        response.status(400).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  },
);

/** PATCH /admin/storage/configs/:id — configuration update (credential replacement সহ)। */
router.patch(
  "/admin/storage/configs/:id",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  recentAuthRequired,
  async (request, response, next) => {
    try {
      const id = request.params.id;
      const parsed = storageConfigUpdateSchema.safeParse(request.body);
      if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
        response.status(400).json({ success: false, message: "Invalid storage configuration update." });
        return;
      }

      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const updated = await updateStorageConfig(
        db,
        new ObjectId(id),
        parsed.data as Record<string, unknown>,
        adminActorId(request),
      );
      response.json({ success: true, data: serializeStorageConfig(updated) });
    } catch (error) {
      if (error instanceof StorageConfigNotFoundError) {
        response.status(404).json({ success: false, message: error.message });
        return;
      }
      if (error instanceof StorageConfigValidationError || error instanceof UnsafeStorageEndpointError) {
        response.status(400).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  },
);

/** POST /admin/storage/configs/:id/default — default provider পরিবর্তন। */
router.post(
  "/admin/storage/configs/:id/default",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  recentAuthRequired,
  async (request, response, next) => {
    try {
      const id = request.params.id;
      if (typeof id !== "string" || !ObjectId.isValid(id)) {
        response.status(400).json({ success: false, message: "Invalid configuration ID." });
        return;
      }

      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const updated = await setDefaultStorageConfig(db, new ObjectId(id), adminActorId(request));
      response.json({ success: true, data: serializeStorageConfig(updated) });
    } catch (error) {
      if (error instanceof StorageConfigNotFoundError) {
        response.status(404).json({ success: false, message: error.message });
        return;
      }
      if (error instanceof StorageConfigValidationError) {
        response.status(400).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  },
);

/** DELETE /admin/storage/configs/:id — document reference থাকলে প্রত্যাখ্যাত। */
router.delete(
  "/admin/storage/configs/:id",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  recentAuthRequired,
  async (request, response, next) => {
    try {
      const id = request.params.id;
      if (typeof id !== "string" || !ObjectId.isValid(id)) {
        response.status(400).json({ success: false, message: "Invalid configuration ID." });
        return;
      }

      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      await deleteStorageConfig(db, new ObjectId(id), adminActorId(request));
      response.json({ success: true, id });
    } catch (error) {
      if (error instanceof StorageConfigNotFoundError) {
        response.status(404).json({ success: false, message: error.message });
        return;
      }
      if (error instanceof StorageConfigInUseError) {
        response.status(409).json({ success: false, message: error.message });
        return;
      }
      if (error instanceof StorageConfigValidationError) {
        response.status(400).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  },
);

/** POST /admin/storage/configs/:id/test — real connection test (synthetic object)। */
router.post(
  "/admin/storage/configs/:id/test",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const id = request.params.id;
      if (typeof id !== "string" || !ObjectId.isValid(id)) {
        response.status(400).json({ success: false, message: "Invalid configuration ID." });
        return;
      }

      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const config = await db
        .collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION)
        .findOne({ _id: new ObjectId(id) });
      if (!config) {
        response.status(404).json({ success: false, message: "Storage configuration not found." });
        return;
      }

      const { buildStorageFromConfig, recordStorageAudit } = await import(
        "../lib/medical-storage-service.js"
      );
      const result = await testStorageConnection(buildStorageFromConfig(config));

      await db
        .collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION)
        .updateOne(
          { _id: config._id },
          {
            $set: {
              lastTestedAt: new Date(),
              lastTestStatus: result.ok ? "success" : "failed",
              lastTestMessage: result.message,
              updatedAt: new Date(),
            },
          },
        );
      await recordStorageAudit(db, {
        configId: config._id,
        provider: config.provider,
        actorId: adminActorId(request),
        action: "connection_test",
        outcome: result.ok ? "success" : "failed",
        metadata: { provider: config.provider, durationMs: result.durationMs },
      });

      response.status(result.ok ? 200 : 502).json({ success: result.ok, data: result });
    } catch (error) {
      if (error instanceof MedicalStorageConfigError || error instanceof UnsafeStorageEndpointError) {
        response.status(400).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  },
);

/** GET /admin/storage/configs/:id/usage — document reference count (delete guard)। */
router.get(
  "/admin/storage/configs/:id/usage",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const id = request.params.id;
      if (typeof id !== "string" || !ObjectId.isValid(id)) {
        response.status(400).json({ success: false, message: "Invalid configuration ID." });
        return;
      }
      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const documents = await countDocumentsUsingConfig(db, new ObjectId(id));
      response.json({ success: true, data: { documents } });
    } catch (error) {
      next(error);
    }
  },
);

/** GET /admin/storage/audit — storage configuration audit history। */
router.get(
  "/admin/storage/audit",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  async (request, response, next) => {
    try {
      const limit = Math.min(Number(request.query.limit ?? 50) || 50, 200);
      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const entries = await db
        .collection<MedicalStorageAuditDocument>(MEDICAL_STORAGE_AUDIT_COLLECTION)
        .find({})
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
      response.json({ success: true, data: entries.map(serializeStorageAudit) });
    } catch (error) {
      next(error);
    }
  },
);

/** PATCH /admin/storage/policy — file size ও patient quota। */
router.patch(
  "/admin/storage/policy",
  privateNoStore,
  authMiddleware,
  requireRole("admin"),
  recentAuthRequired,
  async (request, response, next) => {
    try {
      const parsed = storagePolicySchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid storage policy." });
        return;
      }
      const { db } = await connectionProvider();
      await ensureStorageConfigIndexes(db);
      const collection = db.collection("medical_storage_policy");
      const updated = await collection.findOneAndUpdate(
        { _id: "default" as unknown as ObjectId },
        {
          $set: {
            maxFileBytes: parsed.data.maxFileBytes ?? null,
            maxPatientBytes: parsed.data.maxPatientBytes ?? null,
            updatedBy: adminActorId(request),
            updatedAt: new Date(),
          },
        },
        { upsert: true, returnDocument: "after" },
      );
      response.json({
        success: true,
        data: {
          maxFileBytes: updated?.maxFileBytes ?? null,
          maxPatientBytes: updated?.maxPatientBytes ?? null,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
