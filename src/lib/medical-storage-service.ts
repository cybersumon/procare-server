import crypto from "node:crypto";
import { ObjectId, type Db } from "mongodb";

import { getMedicalStorageConfig } from "../config/env.js";
import { isSecretPersistenceAvailable } from "./medical-config-crypto.js";
import {
  MEDICAL_DOCUMENT_COLLECTION,
  type MedicalDocumentDocument,
} from "./medical-documents.js";
import {
  LocalMedicalStorage,
  MedicalStorageConfigError,
  S3CompatibleMedicalStorage,
  generateStorageKey,
  type MedicalStorage,
} from "./medical-storage.js";
import {
  MEDICAL_STORAGE_AUDIT_COLLECTION,
  MEDICAL_STORAGE_CONFIG_COLLECTION,
  UnsafeStorageEndpointError,
  decryptCredential,
  encryptCredential,
  validateAwsEndpoint,
  validateAwsRegion,
  validateBucketName,
  validateR2Endpoint,
  type MedicalStorageAuditDocument,
  type MedicalStorageConfigDocument,
  type StorageConfigInput,
  type StorageProviderKind,
} from "./medical-storage-config.js";

/**
 * Storage configuration service (Phase 16B.4.2)।
 *
 * - DB-backed configuration না থাকলে environment config-এ fallback (backward compatible)।
 * - প্রতিটি document তার `storageConfigId` দিয়ে নিজের provider খুঁজে পায়, তাই
 *   default provider বদলালেও পুরোনো document accessible থাকে।
 * - Credential কখনো log বা response-এ যায় না।
 */

export class StorageConfigInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageConfigInUseError";
  }
}

export class StorageConfigNotFoundError extends Error {
  constructor(message = "Storage configuration not found.") {
    super(message);
    this.name = "StorageConfigNotFoundError";
  }
}

export class StorageConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageConfigValidationError";
  }
}

// ───────────────────────────────────────────────
// Audit
// ───────────────────────────────────────────────

export async function recordStorageAudit(
  db: Db,
  entry: {
    configId: ObjectId | null;
    provider: StorageProviderKind | null;
    actorId: ObjectId | null;
    action: string;
    outcome: "success" | "failed" | "denied";
    metadata?: Record<string, string | number | boolean | null>;
  },
): Promise<void> {
  try {
    await db.collection<MedicalStorageAuditDocument>(MEDICAL_STORAGE_AUDIT_COLLECTION).insertOne({
      _id: new ObjectId(),
      configId: entry.configId,
      provider: entry.provider,
      actorId: entry.actorId,
      action: entry.action,
      outcome: entry.outcome,
      // কখনো credential বা secret metadata-তে নয়।
      metadata: entry.metadata ?? {},
      createdAt: new Date(),
    });
  } catch {
    console.warn("Storage configuration audit write failed.");
  }
}

// ───────────────────────────────────────────────
// Storage resolution
// ───────────────────────────────────────────────

/** একটি DB configuration থেকে MedicalStorage তৈরি করি। */
export function buildStorageFromConfig(doc: MedicalStorageConfigDocument): MedicalStorage {
  if (doc.provider === "local") {
    if (!doc.localDir) {
      throw new MedicalStorageConfigError("Local storage configuration is missing a directory.");
    }
    return new LocalMedicalStorage(doc.localDir);
  }

  const accessKeyId = decryptCredential(doc.accessKeyIdEncrypted) ?? undefined;
  const secretAccessKey = decryptCredential(doc.secretAccessKeyEncrypted) ?? undefined;

  if (doc.provider === "r2") {
    const endpoint = validateR2Endpoint(doc.endpoint, doc.accountId);
    return new S3CompatibleMedicalStorage({
      provider: "r2",
      bucket: doc.bucket ?? "",
      region: "auto",
      endpoint,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      // R2 শুধু AES256 SSE সমর্থন করে।
      sse: doc.sse === "AES256" ? "AES256" : undefined,
    });
  }

  return new S3CompatibleMedicalStorage({
    provider: "s3",
    bucket: doc.bucket ?? "",
    region: doc.region ?? "",
    endpoint: validateAwsEndpoint(doc.endpoint) ?? undefined,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: doc.forcePathStyle,
    sse: doc.sse ?? undefined,
    kmsKeyId: doc.kmsKeyId ?? undefined,
  });
}

/** Default (active) DB configuration — না থাকলে null। */
export async function getDefaultStorageConfig(
  db: Db,
): Promise<MedicalStorageConfigDocument | null> {
  return db
    .collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION)
    .findOne({ isDefault: true, enabled: true });
}

/**
 * নতুন upload-এর জন্য active storage।
 * DB-তে default configuration থাকলে সেটি, নাহলে environment config।
 */
export async function getActiveStorage(db: Db): Promise<{
  storage: MedicalStorage;
  configId: ObjectId | null;
}> {
  const config = await getDefaultStorageConfig(db);
  if (config) {
    return { storage: buildStorageFromConfig(config), configId: config._id };
  }
  // Backward compatibility — environment-based storage।
  const { getMedicalStorage } = await import("./medical-storage.js");
  return { storage: getMedicalStorage(), configId: null };
}

/**
 * একটি document-এর নিজের storage configuration resolve করি।
 * `storageConfigId` থাকলে সেই immutable configuration; নাহলে env fallback।
 */
export async function resolveStorageForDocument(
  db: Db,
  document: Pick<MedicalDocumentDocument, "storageConfigId" | "storageProvider">,
): Promise<MedicalStorage> {
  if (document.storageConfigId) {
    const config = await db
      .collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION)
      .findOne({ _id: document.storageConfigId });
    if (!config) {
      throw new MedicalStorageConfigError(
        "The storage configuration referenced by this document no longer exists.",
      );
    }
    return buildStorageFromConfig(config);
  }
  const { getMedicalStorage } = await import("./medical-storage.js");
  return getMedicalStorage();
}

// ───────────────────────────────────────────────
// Connection testing — synthetic object
// ───────────────────────────────────────────────

export interface ConnectionTestResult {
  ok: boolean;
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  durationMs: number;
  message: string;
}

/**
 * Real provider connection test — synthetic randomly named object দিয়ে
 * write → read → integrity → delete যাচাই। কোনো existing patient object
 * পড়া বা বদলানো হয় না। ব্যর্থ হলেও cleanup চেষ্টা করা হয়।
 */
export async function testStorageConnection(storage: MedicalStorage): Promise<ConnectionTestResult> {
  const startedAt = Date.now();
  const steps: ConnectionTestResult["steps"] = [];
  const key = generateStorageKey();
  const payload = Buffer.from(`procare-connection-test:${crypto.randomUUID()}`);
  const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");

  const push = (step: string, ok: boolean, detail: string) => {
    steps.push({ step, ok, detail });
  };

  try {
    await storage.put(key, payload, "application/octet-stream");
    push("write", true, "Synthetic test object written.");
  } catch {
    push("write", false, "Could not write the synthetic test object.");
    return {
      ok: false,
      steps,
      durationMs: Date.now() - startedAt,
      message: "Connection test failed at the write step.",
    };
  }

  try {
    const readBack = await storage.getBuffer(key);
    const actualHash = crypto.createHash("sha256").update(readBack).digest("hex");
    push("read", true, "Test object read back successfully.");
    if (actualHash !== expectedHash) {
      push("integrity", false, "Read-back content did not match the written object.");
      return {
        ok: false,
        steps,
        durationMs: Date.now() - startedAt,
        message: "Connection test failed: content integrity mismatch.",
      };
    }
    push("integrity", true, "SHA-256 of read-back content matched.");
  } catch {
    push("read", false, "Could not read the synthetic test object back.");
    return {
      ok: false,
      steps,
      durationMs: Date.now() - startedAt,
      message: "Connection test failed at the read step.",
    };
  } finally {
    // Cleanup — write সফল হয়েছে, তাই test object মোছার চেষ্টা করি।
    try {
      await storage.delete(key);
      push("delete", true, "Synthetic test object deleted.");
    } catch {
      push("delete", false, "Could not delete the synthetic test object.");
    }
  }

  const deleteStep = steps.find((step) => step.step === "delete");
  if (deleteStep && !deleteStep.ok) {
    return {
      ok: false,
      steps,
      durationMs: Date.now() - startedAt,
      message: "Connection test failed at the cleanup step.",
    };
  }

  return {
    ok: true,
    steps,
    durationMs: Date.now() - startedAt,
    message: "Connection test passed: write, read, integrity and delete all succeeded.",
  };
}

// ───────────────────────────────────────────────
// Configuration CRUD
// ───────────────────────────────────────────────

function normalizeConfigInput(input: StorageConfigInput): {
  localDir: string | null;
  bucket: string | null;
  region: string | null;
  endpoint: string | null;
  accountId: string | null;
  forcePathStyle: boolean;
  sse: string | null;
  kmsKeyId: string | null;
  accessKeyId: string | null;
  secretAccessKey: string | null;
} {
  if (input.provider === "local") {
    return {
      localDir: input.localDir,
      bucket: null,
      region: null,
      endpoint: null,
      accountId: null,
      forcePathStyle: false,
      sse: null,
      kmsKeyId: null,
      accessKeyId: null,
      secretAccessKey: null,
    };
  }

  if (input.provider === "r2") {
    const accountId = input.accountId.trim().toLowerCase();
    const endpoint = validateR2Endpoint(input.endpoint, accountId);
    return {
      localDir: null,
      bucket: validateBucketName(input.bucket),
      region: "auto",
      endpoint,
      accountId,
      forcePathStyle: true,
      // R2 শুধু AES256 SSE সমর্থন করে।
      sse: input.sse === "AES256" ? "AES256" : null,
      kmsKeyId: null,
      accessKeyId: input.accessKeyId ?? null,
      secretAccessKey: input.secretAccessKey ?? null,
    };
  }

  return {
    localDir: null,
    bucket: validateBucketName(input.bucket),
    region: validateAwsRegion(input.region),
    endpoint: validateAwsEndpoint(input.endpoint),
    accountId: null,
    forcePathStyle: input.forcePathStyle,
    sse: input.sse ?? null,
    kmsKeyId: input.kmsKeyId ?? null,
    accessKeyId: input.accessKeyId ?? null,
    secretAccessKey: input.secretAccessKey ?? null,
  };
}

export async function createStorageConfig(
  db: Db,
  input: StorageConfigInput,
  actorId: ObjectId | null,
): Promise<MedicalStorageConfigDocument> {
  const normalized = normalizeConfigInput(input);

  // Credential থাকলে encryption key বাধ্যতামূলক — নাহলে fail securely।
  const hasSecret = Boolean(normalized.accessKeyId || normalized.secretAccessKey);
  if (hasSecret && !isSecretPersistenceAvailable()) {
    throw new StorageConfigValidationError(
      "MEDICAL_CONFIG_ENCRYPTION_KEY is not configured. Database-backed secret persistence is disabled.",
    );
  }

  const collection = db.collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION);
  const now = new Date();
  const doc: MedicalStorageConfigDocument = {
    _id: new ObjectId(),
    provider: input.provider,
    label: input.label,
    isDefault: false,
    enabled: input.enabled,
    localDir: normalized.localDir,
    bucket: normalized.bucket,
    region: normalized.region,
    endpoint: normalized.endpoint,
    accountId: normalized.accountId,
    forcePathStyle: normalized.forcePathStyle,
    sse: normalized.sse,
    kmsKeyId: normalized.kmsKeyId,
    accessKeyIdEncrypted: encryptCredential(normalized.accessKeyId),
    secretAccessKeyEncrypted: encryptCredential(normalized.secretAccessKey),
    lastTestedAt: null,
    lastTestStatus: "untested",
    lastTestMessage: null,
    createdBy: actorId,
    updatedBy: actorId,
    createdAt: now,
    updatedAt: now,
  };

  await collection.insertOne(doc);

  if (input.isDefault) {
    await setDefaultStorageConfig(db, doc._id, actorId);
    doc.isDefault = true;
  }

  await recordStorageAudit(db, {
    configId: doc._id,
    provider: doc.provider,
    actorId,
    action: "config_created",
    outcome: "success",
    metadata: { provider: doc.provider, label: doc.label },
  });

  return doc;
}

export async function updateStorageConfig(
  db: Db,
  configId: ObjectId,
  patch: Record<string, unknown>,
  actorId: ObjectId | null,
): Promise<MedicalStorageConfigDocument> {
  const collection = db.collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION);
  const existing = await collection.findOne({ _id: configId });
  if (!existing) throw new StorageConfigNotFoundError();

  const update: Record<string, unknown> = { updatedAt: new Date(), updatedBy: actorId };

  if (typeof patch.label === "string") update.label = patch.label;
  if (typeof patch.enabled === "boolean") update.enabled = patch.enabled;
  if (typeof patch.localDir === "string") update.localDir = patch.localDir;
  if (typeof patch.bucket === "string") update.bucket = validateBucketName(patch.bucket);
  if (typeof patch.region === "string") update.region = validateAwsRegion(patch.region);
  if (typeof patch.endpoint === "string") {
    update.endpoint =
      existing.provider === "r2"
        ? validateR2Endpoint(patch.endpoint, existing.accountId)
        : validateAwsEndpoint(patch.endpoint);
  }
  if (typeof patch.accountId === "string") {
    const accountId = patch.accountId.trim().toLowerCase();
    update.accountId = accountId;
    update.endpoint = validateR2Endpoint(
      typeof patch.endpoint === "string" ? patch.endpoint : existing.endpoint,
      accountId,
    );
  }
  if (typeof patch.forcePathStyle === "boolean") update.forcePathStyle = patch.forcePathStyle;
  if (typeof patch.sse === "string") {
    // R2 aws:kms সমর্থন করে না।
    if (existing.provider === "r2" && patch.sse !== "AES256") {
      throw new StorageConfigValidationError("Cloudflare R2 supports only AES256 server-side encryption.");
    }
    update.sse = patch.sse;
  }
  if (typeof patch.kmsKeyId === "string") update.kmsKeyId = patch.kmsKeyId;

  // Credential replacement — শুধু নতুন value দিলে; খালি মানে অপরিবর্তিত।
  if (typeof patch.accessKeyId === "string" && patch.accessKeyId.trim()) {
    if (!isSecretPersistenceAvailable()) {
      throw new StorageConfigValidationError(
        "MEDICAL_CONFIG_ENCRYPTION_KEY is not configured. Database-backed secret persistence is disabled.",
      );
    }
    update.accessKeyIdEncrypted = encryptCredential(patch.accessKeyId.trim());
  }
  if (typeof patch.secretAccessKey === "string" && patch.secretAccessKey.trim()) {
    if (!isSecretPersistenceAvailable()) {
      throw new StorageConfigValidationError(
        "MEDICAL_CONFIG_ENCRYPTION_KEY is not configured. Database-backed secret persistence is disabled.",
      );
    }
    update.secretAccessKeyEncrypted = encryptCredential(patch.secretAccessKey.trim());
  }

  const updated = await collection.findOneAndUpdate(
    { _id: configId },
    { $set: update },
    { returnDocument: "after" },
  );
  if (!updated) throw new StorageConfigNotFoundError();

  await recordStorageAudit(db, {
    configId,
    provider: existing.provider,
    actorId,
    action: "config_updated",
    outcome: "success",
    metadata: {
      provider: existing.provider,
      credentialsReplaced: Boolean(
        (typeof patch.accessKeyId === "string" && patch.accessKeyId.trim()) ||
          (typeof patch.secretAccessKey === "string" && patch.secretAccessKey.trim()),
      ),
    },
  });

  return updated;
}

export async function setDefaultStorageConfig(
  db: Db,
  configId: ObjectId,
  actorId: ObjectId | null,
): Promise<MedicalStorageConfigDocument> {
  const collection = db.collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION);
  const target = await collection.findOne({ _id: configId });
  if (!target) throw new StorageConfigNotFoundError();
  if (!target.enabled) {
    throw new StorageConfigValidationError("A disabled configuration cannot be set as default.");
  }

  await collection.updateMany(
    { isDefault: true, _id: { $ne: configId } },
    { $set: { isDefault: false, updatedAt: new Date(), updatedBy: actorId } },
  );
  const updated = await collection.findOneAndUpdate(
    { _id: configId },
    { $set: { isDefault: true, updatedAt: new Date(), updatedBy: actorId } },
    { returnDocument: "after" },
  );
  if (!updated) throw new StorageConfigNotFoundError();

  await recordStorageAudit(db, {
    configId,
    provider: target.provider,
    actorId,
    action: "default_provider_changed",
    outcome: "success",
    metadata: { provider: target.provider, label: target.label },
  });

  return updated;
}

/** একটি configuration-এ কতগুলো document নির্ভর করে (delete/modify guard)। */
export async function countDocumentsUsingConfig(db: Db, configId: ObjectId): Promise<number> {
  return db
    .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
    .countDocuments({ storageConfigId: configId, status: { $ne: "deleted" } });
}

export async function deleteStorageConfig(
  db: Db,
  configId: ObjectId,
  actorId: ObjectId | null,
): Promise<void> {
  const collection = db.collection<MedicalStorageConfigDocument>(MEDICAL_STORAGE_CONFIG_COLLECTION);
  const existing = await collection.findOne({ _id: configId });
  if (!existing) throw new StorageConfigNotFoundError();

  const inUse = await countDocumentsUsingConfig(db, configId);
  if (inUse > 0) {
    throw new StorageConfigInUseError(
      `This configuration is still referenced by ${inUse} medical document(s) and cannot be deleted.`,
    );
  }
  if (existing.isDefault) {
    throw new StorageConfigValidationError(
      "The default configuration cannot be deleted. Set another provider as default first.",
    );
  }

  await collection.deleteOne({ _id: configId });
  await recordStorageAudit(db, {
    configId,
    provider: existing.provider,
    actorId,
    action: "config_deleted",
    outcome: "success",
    metadata: { provider: existing.provider, label: existing.label },
  });
}

// ───────────────────────────────────────────────
// Usage — real aggregate, কোনো অনুমান নয়
// ───────────────────────────────────────────────

export interface StorageUsageSummary {
  totalDocuments: number;
  totalBytes: number;
  byProvider: Array<{ provider: string; documents: number; bytes: number }>;
}

export async function getStorageUsage(db: Db): Promise<StorageUsageSummary> {
  const rows = await db
    .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
    .aggregate<{ _id: string; documents: number; bytes: number }>([
      { $match: { status: { $ne: "deleted" } } },
      {
        $group: {
          _id: "$storageProvider",
          documents: { $sum: 1 },
          bytes: { $sum: "$sizeBytes" },
        },
      },
    ])
    .toArray();

  const byProvider = rows.map((row) => ({
    provider: row._id ?? "unknown",
    documents: Number(row.documents ?? 0),
    bytes: Number(row.bytes ?? 0),
  }));

  return {
    totalDocuments: byProvider.reduce((sum, row) => sum + row.documents, 0),
    totalBytes: byProvider.reduce((sum, row) => sum + row.bytes, 0),
    byProvider,
  };
}

/** Environment-based storage health (DB config না থাকলে)। */
export async function getEnvironmentStorageHealth(): Promise<{
  provider: string;
  ok: boolean;
  reason: string | null;
}> {
  try {
    const config = getMedicalStorageConfig();
    const { getMedicalStorage } = await import("./medical-storage.js");
    const storage = getMedicalStorage();
    const health = await storage.healthCheck();
    return {
      provider: config.MEDICAL_STORAGE_PROVIDER,
      ok: health.ok,
      reason: health.reason ?? null,
    };
  } catch (error) {
    if (error instanceof MedicalStorageConfigError) {
      return { provider: "unconfigured", ok: false, reason: error.message };
    }
    if (error instanceof UnsafeStorageEndpointError) {
      return { provider: "unconfigured", ok: false, reason: error.message };
    }
    return { provider: "unconfigured", ok: false, reason: "Storage health check failed." };
  }
}
