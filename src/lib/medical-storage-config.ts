import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import {
  decryptSecret,
  encryptSecret,
  isSecretPersistenceAvailable,
  maskEncryptedSecret,
} from "./medical-config-crypto.js";

/**
 * Medical storage configuration model (Phase 16B.4.2)।
 *
 * - প্রতিটি provider configuration একটি immutable reference (`_id`) হিসেবে
 *   document-এ সংরক্ষিত হয়, তাই default provider বদলালেও পুরোনো document
 *   তার নিজের configuration দিয়েই accessible থাকে।
 * - Credential কখনো plaintext-এ সংরক্ষিত বা frontend-এ ফেরত দেওয়া হয় না।
 * - Endpoint allowlist (AWS S3 / Cloudflare R2) SSRF প্রতিরোধ করে।
 */

export const MEDICAL_STORAGE_CONFIG_COLLECTION = "medical_storage_configs";
export const MEDICAL_STORAGE_AUDIT_COLLECTION = "medical_storage_audit";

export const STORAGE_PROVIDERS = ["local", "s3", "r2"] as const;
export type StorageProviderKind = (typeof STORAGE_PROVIDERS)[number];

export const STORAGE_PROVIDER_LABELS: Record<StorageProviderKind, string> = {
  local: "Local private filesystem",
  s3: "Amazon S3",
  r2: "Cloudflare R2",
};

export type StorageTestStatus = "untested" | "success" | "failed";

export interface MedicalStorageConfigDocument {
  _id: ObjectId;
  provider: StorageProviderKind;
  label: string;
  isDefault: boolean;
  enabled: boolean;
  /** local */
  localDir: string | null;
  /** s3 / r2 */
  bucket: string | null;
  region: string | null;
  endpoint: string | null;
  accountId: string | null;
  forcePathStyle: boolean;
  sse: string | null;
  kmsKeyId: string | null;
  /** AES-256-GCM encrypted — কখনো plaintext নয় */
  accessKeyIdEncrypted: string | null;
  secretAccessKeyEncrypted: string | null;
  lastTestedAt: Date | null;
  lastTestStatus: StorageTestStatus;
  lastTestMessage: string | null;
  createdBy: ObjectId | null;
  updatedBy: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MedicalStorageAuditDocument {
  _id: ObjectId;
  configId: ObjectId | null;
  provider: StorageProviderKind | null;
  actorId: ObjectId | null;
  action: string;
  outcome: "success" | "failed" | "denied";
  metadata: Record<string, string | number | boolean | null>;
  createdAt: Date;
}

// ───────────────────────────────────────────────
// SSRF protection — শুধু অনুমোদিত provider endpoint
// ───────────────────────────────────────────────

const AWS_S3_ENDPOINT_PATTERN =
  /^https:\/\/([a-z0-9-]+\.)*s3([.-][a-z0-9-]+)*\.amazonaws\.com(\.cn)?\/?$/i;
const R2_ENDPOINT_PATTERN = /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com\/?$/i;
const R2_ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/;

export class UnsafeStorageEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeStorageEndpointError";
  }
}

/** AWS S3 endpoint যাচাই — শুধু amazonaws.com host, HTTPS, কোনো credential/query নয়। */
export function validateAwsEndpoint(endpoint: string | null | undefined): string | null {
  if (!endpoint) return null;
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  if (!AWS_S3_ENDPOINT_PATTERN.test(trimmed)) {
    throw new UnsafeStorageEndpointError(
      "Amazon S3 endpoint must be an HTTPS amazonaws.com endpoint.",
    );
  }
  return trimmed.replace(/\/$/, "");
}

/** Cloudflare R2 endpoint যাচাই — account ID ভিত্তিক host বাধ্যতামূলক। */
export function validateR2Endpoint(
  endpoint: string | null | undefined,
  accountId: string | null | undefined,
): string {
  const normalizedAccountId = (accountId ?? "").trim();
  if (!R2_ACCOUNT_ID_PATTERN.test(normalizedAccountId)) {
    throw new UnsafeStorageEndpointError(
      "Cloudflare R2 account ID must be a 32-character hexadecimal string.",
    );
  }
  const expected = `https://${normalizedAccountId.toLowerCase()}.r2.cloudflarestorage.com`;
  const trimmed = (endpoint ?? "").trim().replace(/\/$/, "");
  if (trimmed && trimmed.toLowerCase() !== expected) {
    throw new UnsafeStorageEndpointError(
      "Cloudflare R2 endpoint must match the configured account ID.",
    );
  }
  if (!R2_ENDPOINT_PATTERN.test(expected)) {
    throw new UnsafeStorageEndpointError("Cloudflare R2 endpoint is invalid.");
  }
  return expected;
}

export function validateBucketName(bucket: string): string {
  const trimmed = bucket.trim();
  if (!BUCKET_NAME_PATTERN.test(trimmed)) {
    throw new UnsafeStorageEndpointError("Bucket name is not valid.");
  }
  return trimmed;
}

export function validateAwsRegion(region: string): string {
  const trimmed = region.trim();
  if (!AWS_REGION_PATTERN.test(trimmed)) {
    throw new UnsafeStorageEndpointError("AWS region is not valid.");
  }
  return trimmed;
}

// ───────────────────────────────────────────────
// Schemas
// ───────────────────────────────────────────────

const optionalText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional(),
);

const baseConfigFields = {
  label: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
};

export const localStorageConfigSchema = z
  .object({
    provider: z.literal("local"),
    ...baseConfigFields,
    localDir: z.string().trim().min(1).max(500),
  })
  .strict();

export const s3StorageConfigSchema = z
  .object({
    provider: z.literal("s3"),
    ...baseConfigFields,
    bucket: z.string().trim().min(3).max(63),
    region: z.string().trim().min(2).max(32),
    endpoint: optionalText,
    accessKeyId: optionalText,
    secretAccessKey: optionalText,
    forcePathStyle: z.boolean().default(false),
    sse: z.enum(["AES256", "aws:kms"]).optional(),
    kmsKeyId: optionalText,
  })
  .strict();

export const r2StorageConfigSchema = z
  .object({
    provider: z.literal("r2"),
    ...baseConfigFields,
    accountId: z.string().trim().min(32).max(32),
    bucket: z.string().trim().min(3).max(63),
    endpoint: optionalText,
    accessKeyId: optionalText,
    secretAccessKey: optionalText,
    sse: z.enum(["AES256"]).optional(),
  })
  .strict();

export const storageConfigInputSchema = z.discriminatedUnion("provider", [
  localStorageConfigSchema,
  s3StorageConfigSchema,
  r2StorageConfigSchema,
]);

export type StorageConfigInput = z.infer<typeof storageConfigInputSchema>;

export const storageConfigUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
    localDir: optionalText,
    bucket: optionalText,
    region: optionalText,
    endpoint: optionalText,
    accountId: optionalText,
    accessKeyId: optionalText,
    secretAccessKey: optionalText,
    forcePathStyle: z.boolean().optional(),
    sse: z.enum(["AES256", "aws:kms"]).optional(),
    kmsKeyId: optionalText,
  })
  .strict();

export const storagePolicySchema = z
  .object({
    maxFileBytes: z.number().int().min(1).max(200 * 1024 * 1024).optional(),
    maxPatientBytes: z.number().int().min(1).max(2 * 1024 * 1024 * 1024).optional(),
  })
  .strict();

// ───────────────────────────────────────────────
// Serializer — secret কখনো বের হয় না
// ───────────────────────────────────────────────

export function serializeStorageConfig(doc: MedicalStorageConfigDocument) {
  return {
    id: String(doc._id),
    provider: doc.provider,
    providerLabel: STORAGE_PROVIDER_LABELS[doc.provider],
    label: doc.label,
    isDefault: doc.isDefault,
    enabled: doc.enabled,
    localDir: doc.localDir,
    bucket: doc.bucket,
    region: doc.region,
    endpoint: doc.endpoint,
    accountId: doc.accountId,
    forcePathStyle: doc.forcePathStyle,
    sse: doc.sse,
    kmsKeyId: doc.kmsKeyId,
    // Credential কখনো পূর্ণ নয় — শুধু masked preview।
    accessKeyIdMasked: maskEncryptedSecret(doc.accessKeyIdEncrypted),
    secretAccessKeyMasked: maskEncryptedSecret(doc.secretAccessKeyEncrypted),
    hasAccessKeyId: Boolean(doc.accessKeyIdEncrypted),
    hasSecretAccessKey: Boolean(doc.secretAccessKeyEncrypted),
    lastTestedAt: doc.lastTestedAt,
    lastTestStatus: doc.lastTestStatus,
    lastTestMessage: doc.lastTestMessage,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function serializeStorageAudit(doc: MedicalStorageAuditDocument) {
  return {
    id: String(doc._id),
    configId: doc.configId ? String(doc.configId) : null,
    provider: doc.provider,
    action: doc.action,
    outcome: doc.outcome,
    metadata: doc.metadata,
    createdAt: doc.createdAt,
  };
}

// ───────────────────────────────────────────────
// Credential helpers
// ───────────────────────────────────────────────

export function encryptCredential(value: string | undefined | null): string | null {
  if (!value) return null;
  if (!isSecretPersistenceAvailable()) {
    throw new Error(
      "MEDICAL_CONFIG_ENCRYPTION_KEY is not configured. Database-backed secret persistence is disabled.",
    );
  }
  return encryptSecret(value);
}

export function decryptCredential(payload: string | null | undefined): string | null {
  if (!payload) return null;
  return decryptSecret(payload);
}

// ───────────────────────────────────────────────
// Indexes
// ───────────────────────────────────────────────

let indexesPromise: Promise<void> | undefined;

export function resetStorageConfigIndexesForTests(): void {
  indexesPromise = undefined;
}

export function ensureStorageConfigIndexes(db: Db): Promise<void> {
  indexesPromise ??= Promise.all([
    db
      .collection(MEDICAL_STORAGE_CONFIG_COLLECTION)
      .createIndex({ provider: 1, label: 1 }),
    db
      .collection(MEDICAL_STORAGE_CONFIG_COLLECTION)
      .createIndex({ isDefault: 1 }),
    db
      .collection(MEDICAL_STORAGE_AUDIT_COLLECTION)
      .createIndex({ createdAt: -1 }),
    db
      .collection(MEDICAL_STORAGE_AUDIT_COLLECTION)
      .createIndex({ configId: 1, createdAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesPromise = undefined;
      throw error;
    });

  return indexesPromise;
}
