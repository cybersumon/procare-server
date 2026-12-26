import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { getMedicalStorageConfig, isProductionEnvironment } from "../config/env.js";

/**
 * Private medical document storage abstraction।
 *
 * - `local`: private filesystem directory (persistent disk প্রয়োজন; Vercel/serverless
 *   ephemeral filesystem-এ ব্যবহার করা যাবে না)।
 * - `s3`: S3-compatible private bucket (HTTPS বাধ্যতামূলক; bucket অবশ্যই private)।
 *
 * কখনোই ImgBB বা কোনো public directory ব্যবহার করা হয় না। Storage key সবসময়
 * server-side opaque (UUID ভিত্তিক) — user-supplied path কখনো গ্রহণ করা হয় না।
 */

export type MedicalStorageProvider = "local" | "s3";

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

class LocalMedicalStorage implements MedicalStorage {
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

/**
 * S3-compatible storage — AWS Signature V4 নিজে implement করা হয়েছে যাতে
 * অতিরিক্ত dependency ছাড়াই S3/MinIO/R2-এর সাথে কাজ করে।
 * Bucket অবশ্যই private হতে হবে; কোনো public URL তৈরি বা ফেরত দেওয়া হয় না।
 */
class S3MedicalStorage implements MedicalStorage {
  readonly provider = "s3" as const;
  private readonly bucket: string;
  private readonly region: string;
  private readonly endpoint: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly forcePathStyle: boolean;
  private readonly sse: string | undefined;
  private readonly kmsKeyId: string | undefined;

  constructor(config: {
    bucket: string;
    region: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
    sse?: string;
    kmsKeyId?: string;
  }) {
    this.bucket = config.bucket;
    this.region = config.region;
    this.endpoint = config.endpoint.replace(/\/$/, "");
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.forcePathStyle = config.forcePathStyle;
    this.sse = config.sse;
    this.kmsKeyId = config.kmsKeyId;
  }

  private objectUrl(key: string): string {
    if (!isValidStorageKey(key)) throw new MedicalStorageConfigError("Invalid storage key.");
    if (this.forcePathStyle) return `${this.endpoint}/${this.bucket}/${key}`;
    const url = new URL(this.endpoint);
    return `${url.protocol}//${this.bucket}.${url.host}/${key}`;
  }

  private signRequest(
    method: string,
    url: string,
    payloadHash: string,
    extraHeaders: Record<string, string> = {},
  ): Record<string, string> {
    const parsed = new URL(url);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {
      host: parsed.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...extraHeaders,
    };
    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys
      .map((key) => `${key}:${headers[key].trim()}\n`)
      .join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [
      method,
      parsed.pathname,
      parsed.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const signingKey = this.deriveSigningKey(dateStamp);
    const signature = crypto
      .createHmac("sha256", signingKey)
      .update(stringToSign)
      .digest("hex");

    return {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  private deriveSigningKey(dateStamp: string): Buffer {
    const kDate = crypto
      .createHmac("sha256", `AWS4${this.secretAccessKey}`)
      .update(dateStamp)
      .digest();
    const kRegion = crypto.createHmac("sha256", kDate).update(this.region).digest();
    const kService = crypto.createHmac("sha256", kRegion).update("s3").digest();
    return crypto.createHmac("sha256", kService).update("aws4_request").digest();
  }

  async put(key: string, data: Buffer, contentType: string): Promise<StoredObject> {
    const url = this.objectUrl(key);
    const payloadHash = crypto.createHash("sha256").update(data).digest("hex");
    const extra: Record<string, string> = { "content-type": contentType };
    if (this.sse) {
      extra["x-amz-server-side-encryption"] = this.sse;
      if (this.sse === "aws:kms" && this.kmsKeyId) {
        extra["x-amz-server-side-encryption-aws-kms-key-id"] = this.kmsKeyId;
      }
    }
    const headers = this.signRequest("PUT", url, payloadHash, extra);

    let response: Response;
    try {
      response = await fetch(url, {
        method: "PUT",
        headers,
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new MedicalStorageUnavailableError();
    }
    if (!response.ok) throw new MedicalStorageUnavailableError();
    return { key, size: data.length };
  }

  async getStream(key: string): Promise<Readable> {
    const buffer = await this.getBuffer(key);
    return Readable.from(buffer);
  }

  async getBuffer(key: string): Promise<Buffer> {
    const url = this.objectUrl(key);
    const headers = this.signRequest("GET", url, crypto.createHash("sha256").update("").digest("hex"));
    let response: Response;
    try {
      response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new MedicalStorageUnavailableError();
    }
    if (!response.ok) throw new MedicalStorageUnavailableError();
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const url = this.objectUrl(key);
    const headers = this.signRequest("DELETE", url, crypto.createHash("sha256").update("").digest("hex"));
    let response: Response;
    try {
      response = await fetch(url, { method: "DELETE", headers, signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new MedicalStorageUnavailableError();
    }
    // 404 মানে object আগেই নেই — idempotent delete।
    if (!response.ok && response.status !== 404) throw new MedicalStorageUnavailableError();
  }

  async exists(key: string): Promise<boolean> {
    const url = this.objectUrl(key);
    const headers = this.signRequest("HEAD", url, crypto.createHash("sha256").update("").digest("hex"));
    try {
      const response = await fetch(url, { method: "HEAD", headers, signal: AbortSignal.timeout(15_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; reason?: string }> {
    try {
      const url = `${this.endpoint}/${this.forcePathStyle ? this.bucket : ""}`.replace(/\/$/, "");
      const headers = this.signRequest("HEAD", url, crypto.createHash("sha256").update("").digest("hex"));
      const response = await fetch(url, { method: "HEAD", headers, signal: AbortSignal.timeout(10_000) });
      if (response.ok) return { ok: true };
      return { ok: false, reason: `S3 bucket check failed (HTTP ${response.status}).` };
    } catch {
      return { ok: false, reason: "S3 storage endpoint is unreachable." };
    }
  }
}

let cachedStorage: MedicalStorage | undefined;

/** Config অনুযায়ী storage provider তৈরি করি — config অনুপস্থিত হলে fail securely। */
export function getMedicalStorage(): MedicalStorage {
  if (cachedStorage) return cachedStorage;
  const config = getMedicalStorageConfig();

  if (config.MEDICAL_STORAGE_PROVIDER === "s3") {
    const missing = [
      !config.MEDICAL_STORAGE_S3_BUCKET && "MEDICAL_STORAGE_S3_BUCKET",
      !config.MEDICAL_STORAGE_S3_REGION && "MEDICAL_STORAGE_S3_REGION",
      !config.MEDICAL_STORAGE_S3_ENDPOINT && "MEDICAL_STORAGE_S3_ENDPOINT",
      !config.MEDICAL_STORAGE_S3_ACCESS_KEY_ID && "MEDICAL_STORAGE_S3_ACCESS_KEY_ID",
      !config.MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY && "MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new MedicalStorageConfigError(
        `S3 medical storage is not configured: ${missing.join(", ")}.`,
      );
    }
    if (
      isProductionEnvironment() &&
      !(config.MEDICAL_STORAGE_S3_ENDPOINT ?? "").startsWith("https://")
    ) {
      throw new MedicalStorageConfigError("S3 medical storage endpoint must use HTTPS in production.");
    }
    cachedStorage = new S3MedicalStorage({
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
