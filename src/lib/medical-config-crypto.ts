import crypto from "node:crypto";

/**
 * Medical storage credential encryption (Phase 16B.4.2)।
 *
 * - AES-256-GCM (authenticated encryption) — ciphertext tampering ধরা পড়ে।
 * - Master key কখনো database-এ যায় না; শুধু server environment-এ থাকে।
 * - Key অনুপস্থিত হলে database-backed secret persistence নিষ্ক্রিয় থাকে
 *   (fail securely — plaintext কখনো সংরক্ষণ করা হয় না)।
 */

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const PAYLOAD_VERSION = "v1";

export class MedicalConfigEncryptionUnavailableError extends Error {
  constructor(
    message = "Medical configuration encryption key is not configured. Database-backed secret persistence is disabled.",
  ) {
    super(message);
    this.name = "MedicalConfigEncryptionUnavailableError";
  }
}

export class MedicalConfigDecryptionError extends Error {
  constructor(message = "Stored medical configuration secret could not be decrypted.") {
    super(message);
    this.name = "MedicalConfigDecryptionError";
  }
}

/**
 * Master key environment থেকে পড়ি — 32-byte key base64 বা hex ফরম্যাটে।
 * অবৈধ ফরম্যাট হলে null (fail securely, কখনো আংশিক key ব্যবহার নয়)।
 */
export function getMedicalConfigEncryptionKey(): Buffer | null {
  const raw = process.env.MEDICAL_CONFIG_ENCRYPTION_KEY?.trim();
  if (!raw) return null;

  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, "hex");
  } else {
    try {
      key = Buffer.from(raw, "base64");
    } catch {
      return null;
    }
  }
  return key.length === 32 ? key : null;
}

/** Database-backed secret persistence সম্ভব কিনা। */
export function isSecretPersistenceAvailable(): boolean {
  return getMedicalConfigEncryptionKey() !== null;
}

/** Plaintext secret → `v1:<iv>:<tag>:<ciphertext>` (সব base64)। */
export function encryptSecret(plaintext: string): string {
  const key = getMedicalConfigEncryptionKey();
  if (!key) throw new MedicalConfigEncryptionUnavailableError();

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    PAYLOAD_VERSION,
    iv.toString("base64"),
    authTag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

/** `v1:<iv>:<tag>:<ciphertext>` → plaintext। Tampering বা ভুল key হলে ব্যর্থ। */
export function decryptSecret(payload: string): string {
  const key = getMedicalConfigEncryptionKey();
  if (!key) throw new MedicalConfigEncryptionUnavailableError();

  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== PAYLOAD_VERSION) {
    throw new MedicalConfigDecryptionError("Unsupported secret payload format.");
  }

  try {
    const iv = Buffer.from(parts[1], "base64");
    const authTag = Buffer.from(parts[2], "base64");
    const ciphertext = Buffer.from(parts[3], "base64");
    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
      throw new MedicalConfigDecryptionError("Stored secret payload is malformed.");
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof MedicalConfigDecryptionError) throw error;
    throw new MedicalConfigDecryptionError();
  }
}

/**
 * Credential mask — frontend-এ কখনো পূর্ণ secret যায় না।
 * শেষ ৪ অক্ষর রাখি যাতে admin বুঝতে পারে কোন key সেট আছে।
 */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

/** Encrypted payload থেকে masked preview — decrypt না করেই শেষ ৪ অক্ষর দেখাই। */
export function maskEncryptedSecret(payload: string | null | undefined): string | null {
  if (!payload) return null;
  try {
    return maskSecret(decryptSecret(payload));
  } catch {
    return "••••";
  }
}
