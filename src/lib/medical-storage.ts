import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { getMedicalStorageConfig, isProductionEnvironment } from "../config/env.js";

/**
 * Private medical document storage abstraction (Phase 16B.4.2)।
 *
 * - `local`: private filesystem directory (persistent disk প্রয়োজন)।
 * - `s3`: Amazon S3 — official AWS SDK v3, private bucket, SSE সমর্থিত।
 * - `r2`: Cloudflare R2 — S3-compatible endpoint, region `auto`, শুধু AES256 SSE।
 *
 * কখনোই ImgBB বা কোনো public directory ব্যবহার করা হয় না। Storage key সবসময়
 * server-side opaque (UUID ভিত্তিক) — user-supplied path কখনো গ্রহণ করা হয় না।
 */

export type MedicalStorageProvider = "local" | "s3" | "r2";

export interface StoredObject {
  key: string;
  size: number;
}

export interface MedicalStorage {
  readonly provider: MedicalStorageProvider;
  put(key: string, data: Buffer, contentType: string): Promise<StoredObject>;
  getStream(key: string): Promise<Readable>;
  getBuffer(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  healthCheck(): Promise<{ ok: boolean; reason?: string }>;
}

export class MedicalStorageUnavailableError extends Error {
  constructor(message = "Medical document storage is unavailable.") {
    super(message);
    this.name = "MedicalStorageUnavailableError";
  }
}

export class MedicalStorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MedicalStorageConfigError";
  }
}

const KEY_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** Server-side opaque storage key — UUID v4 (path traversal অসম্ভব)। */
export function generateStorageKey(): string {
  return crypto.randomUUID();
}

/** Storage key যাচাই — শুধু আমাদের নিজের generated UUID গ্রহণযোগ্য। */
export function isValidStorageKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Key থেকে নিরাপদ relative path — traversal প্রতিরোধ। */
function resolveLocalPath(baseDir: string, key: string): string {
  if (!isValidStorageKey(key)) {
    throw new MedicalStorageConfigError("Invalid storage key.");
  }
  const resolvedBase = path.resolve(baseDir);
  const resolved = path.resolve(resolvedBase, key);
  if (!resolved.startsWith(resolvedBase + path.sep)) {
    throw new MedicalStorageConfigError("Storage key escapes the storage directory.");
  }
  return resolved;
}

export class LocalMedicalStorage implements MedicalStorage {
  readonly provider = "local" as const;
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    // আগে থেকেই থাকা directory-র permission শিথিল হলে সেটিও 0700-এ নামাই।
    try {
      await chmod(this.baseDir, 0o700);
    } catch {
      // Windows-এ chmod সীমিত — ব্যর্থ হলেও storage কাজ করবে।
    }
  }

  async put(key: string, data: Buffer): Promise<StoredObject> {
    await this.ensureDir();
    const target = resolveLocalPath(this.baseDir, key);
    // wx flag — একই key-তে overwrite হয় না (collision প্রতিরোধ)।
    await writeFile(target, data, { flag: "wx", mode: 0o600 });
    return { key, size: data.length };
  }

  async getStream(key: string): Promise<Readable> {
    const target = resolveLocalPath(this.baseDir, key);
    return createReadStream(target);
  }

  async getBuffer(key: string): Promise<Buffer> {
    const target = resolveLocalPath(this.baseDir, key);
    return readFile(target);
  }

  async delete(key: string): Promise<void> {
    const target = resolveLocalPath(this.baseDir, key);
    await rm(target, { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      const target = resolveLocalPath(this.baseDir, key);
      await stat(target);
      return true;
    } catch {
      return false;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.ensureDir();
      const probeKey = generateStorageKey();
      const probePath = resolveLocalPath(this.baseDir, probeKey);
      await writeFile(probePath, Buffer.from("probe"), { flag: "wx", mode: 0o600 });
      await rm(probePath, { force: true });
      return { ok: true };
    } catch {
      return { ok: false, reason: "Local medical storage directory is not writable." };
    }
  }
}

export interface S3CompatibleStorageOptions {
  provider: "s3" | "r2";
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  sse?: string;
  kmsKeyId?: string;
  /** Test-এ injected client (mocked SDK)। */
  client?: S3Client;
}

/**
 * Amazon S3 ও Cloudflare R2 — official AWS SDK v3 (`@aws-sdk/client-s3`)।
 * Bucket অবশ্যই private; কোনো public URL তৈরি বা ফেরত দেওয়া হয় না।
 */
export class S3CompatibleMedicalStorage implements MedicalStorage {
  readonly provider: "s3" | "r2";
  private readonly bucket: string;
  private readonly sse: string | undefined;
  private readonly kmsKeyId: string | undefined;
  private readonly client: S3Client;

  constructor(options: S3CompatibleStorageOptions) {
    this.provider = options.provider;
    this.bucket = options.bucket;
    this.sse = options.sse;
    this.kmsKeyId = options.kmsKeyId;

    if (options.client) {
      this.client = options.client;
      return;
    }

    // Credential chain: explicit key থাকলে সেটি, নাহলে SDK-র default chain
    // (env / shared config / instance role)।
    const credentials =
      options.accessKeyId && options.secretAccessKey
        ? { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }
        : undefined;

    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle === true,
      credentials,
    });
  }

  private assertKey(key: string): void {
    if (!isValidStorageKey(key)) throw new MedicalStorageConfigError("Invalid storage key.");
  }

  async put(key: string, data: Buffer, contentType: string): Promise<StoredObject> {
    this.assertKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: data,
          ContentType: contentType,
          ContentLength: data.length,
          ServerSideEncryption: this.sse as "AES256" | "aws:kms" | undefined,
          SSEKMSKeyId: this.sse === "aws:kms" ? this.kmsKeyId : undefined,
        }),
      );
    } catch {
      throw new MedicalStorageUnavailableError();
    }
    return { key, size: data.length };
  }

  async getBuffer(key: string): Promise<Buffer> {
    this.assertKey(key);
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      const body = result.Body;
      if (!body) throw new MedicalStorageUnavailableError();
      const bytes = await body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (error) {
      if (error instanceof MedicalStorageUnavailableError) throw error;
      throw new MedicalStorageUnavailableError();
    }
  }

  async getStream(key: string): Promise<Readable> {
    const buffer = await this.getBuffer(key);
    return Readable.from(buffer);
  }

  async delete(key: string): Promise<void> {
    this.assertKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch {
      throw new MedicalStorageUnavailableError();
    }
  }

  async exists(key: string): Promise<boolean> {
    this.assertKey(key);
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { ok: true };
    } catch {
      return { ok: false, reason: "Storage bucket is not reachable with the configured credentials." };
    }
  }
}

let cachedStorage: MedicalStorage | undefined;

/** Config অনুযায়ী storage provider তৈরি করি — config অনুপস্থিত হলে fail securely। */
export function getMedicalStorage(): MedicalStorage {
  if (cachedStorage) return cachedStorage;
  const config = getMedicalStorageConfig();

  if (config.MEDICAL_STORAGE_PROVIDER === "s3" || config.MEDICAL_STORAGE_PROVIDER === "r2") {
    const isR2 = config.MEDICAL_STORAGE_PROVIDER === "r2";
    const missing = [
      !config.MEDICAL_STORAGE_S3_BUCKET && "MEDICAL_STORAGE_S3_BUCKET",
      !isR2 && !config.MEDICAL_STORAGE_S3_REGION && "MEDICAL_STORAGE_S3_REGION",
      !isR2 && !config.MEDICAL_STORAGE_S3_ENDPOINT && "MEDICAL_STORAGE_S3_ENDPOINT",
      isR2 && !config.MEDICAL_STORAGE_R2_ACCOUNT_ID && "MEDICAL_STORAGE_R2_ACCOUNT_ID",
      !config.MEDICAL_STORAGE_S3_ACCESS_KEY_ID && "MEDICAL_STORAGE_S3_ACCESS_KEY_ID",
      !config.MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY && "MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new MedicalStorageConfigError(
        `Medical storage is not configured: ${missing.join(", ")}.`,
      );
    }

    if (isR2) {
      const accountId = config.MEDICAL_STORAGE_R2_ACCOUNT_ID!;
      const endpoint = `https://${accountId.toLowerCase()}.r2.cloudflarestorage.com`;
      cachedStorage = new S3CompatibleMedicalStorage({
        provider: "r2",
        bucket: config.MEDICAL_STORAGE_S3_BUCKET!,
        region: "auto",
        endpoint,
        accessKeyId: config.MEDICAL_STORAGE_S3_ACCESS_KEY_ID!,
        secretAccessKey: config.MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY!,
        forcePathStyle: true,
        // R2 শুধু AES256 SSE সমর্থন করে; aws:kms গ্রহণযোগ্য নয়।
        sse: config.MEDICAL_STORAGE_S3_SSE === "AES256" ? "AES256" : undefined,
      });
      return cachedStorage;
    }

    if (
      isProductionEnvironment() &&
      !(config.MEDICAL_STORAGE_S3_ENDPOINT ?? "").startsWith("https://")
    ) {
      throw new MedicalStorageConfigError("S3 medical storage endpoint must use HTTPS in production.");
    }
    cachedStorage = new S3CompatibleMedicalStorage({
      provider: "s3",
      bucket: config.MEDICAL_STORAGE_S3_BUCKET!,
      region: config.MEDICAL_STORAGE_S3_REGION!,
      endpoint: config.MEDICAL_STORAGE_S3_ENDPOINT!,
      accessKeyId: config.MEDICAL_STORAGE_S3_ACCESS_KEY_ID!,
      secretAccessKey: config.MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY!,
      forcePathStyle: config.MEDICAL_STORAGE_S3_FORCE_PATH_STYLE === true,
      sse: config.MEDICAL_STORAGE_S3_SSE,
      kmsKeyId: config.MEDICAL_STORAGE_S3_KMS_KEY_ID,
    });
    return cachedStorage;
  }

  const localDir = config.MEDICAL_STORAGE_LOCAL_DIR;
  if (!localDir) {
    throw new MedicalStorageConfigError(
      "Local medical storage requires MEDICAL_STORAGE_LOCAL_DIR (private, persistent directory).",
    );
  }
  cachedStorage = new LocalMedicalStorage(localDir);
  return cachedStorage;
}

/** Test-এ storage inject করার জন্য। */
export function setMedicalStorageForTests(storage: MedicalStorage | undefined): void {
  cachedStorage = storage;
}
