import { setServers } from "node:dns";
import { isIP } from "node:net";
import process from "node:process";

import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const databaseConfigSchema = z.object({
  MONGODB_URI: z.string().trim().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_DB_NAME: z.string().trim().min(1),
  MONGODB_DNS_SERVERS: z
    .string()
    .trim()
    .min(1)
    .transform((value) => value.split(",").map((server) => server.trim()))
    .refine((servers) => servers.every((server) => isIP(server) !== 0))
    .optional(),
});

let appliedDnsServers: string | undefined;

export interface DatabaseConfig {
  uri: string;
  databaseName: string;
}

/**
 * ঐচ্ছিক MONGODB_DNS_SERVERS resolver বসায় — API ও demo seeder উভয়ই একই
 * initialization ব্যবহার করে, যাতে SRV lookup একই DNS path দিয়ে যায়।
 */
function applyConfiguredDnsServers(rawServers: string | string[] | undefined): void {
  if (!rawServers) return;
  const dnsServers = Array.isArray(rawServers)
    ? rawServers.map((server) => server.trim())
    : rawServers.split(",").map((server) => server.trim());
  if (!dnsServers.every((server) => isIP(server) !== 0)) return;
  const dnsServerKey = dnsServers.join(",");
  if (appliedDnsServers !== dnsServerKey) {
    // MongoDB-এর প্রথম SRV lookup শুরু হওয়ার আগেই ঐচ্ছিক resolver বসাই।
    setServers(dnsServers);
    appliedDnsServers = dnsServerKey;
  }
}

export function getDatabaseConfig(): DatabaseConfig {
  // কেবল ডেটাবেস ব্যবহারের সময় স্থানীয় .env লোড ও প্রয়োজনীয় মান যাচাই করি।
  loadDotenv({ quiet: true });

  const result = databaseConfigSchema.safeParse(process.env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`MongoDB configuration missing or invalid: ${fields.join(", ")}.`);
  }

  applyConfiguredDnsServers(result.data.MONGODB_DNS_SERVERS);

  return {
    uri: result.data.MONGODB_URI,
    databaseName: result.data.MONGODB_DB_NAME,
  };
}

// Authentication configuration validation
const authConfigSchema = z.object({
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  CLIENT_URL: z.url(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
});

export function getAuthConfig() {
  // Environment variables লোড করা
  loadDotenv({ quiet: true });

  const result = authConfigSchema.safeParse(process.env);

  if (!result.success) {
    const fields = [
      ...new Set(
        result.error.issues.map((issue) => issue.path[0]),
      ),
    ];

    throw new Error(
      `Authentication configuration invalid: ${fields.join(", ")}`,
    );
  }

  return result.data;
}

const paymentConfigSchema = z.object({
  SSLCOMMERZ_STORE_ID: z.string().trim().min(1),
  SSLCOMMERZ_STORE_PASSWD: z.string().trim().min(1),
  SSLCOMMERZ_BASE_URL: z.url().default("https://sandbox.sslcommerz.com"),
  API_PUBLIC_URL: z.url().optional(),
});

export function getPaymentConfig() {
  loadDotenv({ quiet: true });

  const result = paymentConfigSchema.safeParse(process.env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Payment configuration missing or invalid: ${fields.join(", ")}`);
  }

  return result.data;
}

const dailyConfigSchema = z.object({
  DAILY_API_KEY: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
});

const imgbbConfigSchema = z.object({
  IMGBB_API_KEY: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
});

export function getDailyApiKey(): string | undefined {
  const result = dailyConfigSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error("Daily configuration is invalid: DAILY_API_KEY.");
  }
  return result.data.DAILY_API_KEY;
}

export function getImgBBApiKey(): string | undefined {
  loadDotenv({ quiet: true });
  const result = imgbbConfigSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error("ImgBB configuration is invalid: IMGBB_API_KEY.");
  }
  return result.data.IMGBB_API_KEY;
}

const geminiConfigSchema = z.object({
  GEMINI_API_KEY: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  GEMINI_MODEL: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/)
    .default("gemini-3.8-flash"),
  GEMINI_TIMEOUT_MS: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.coerce.number().int().min(1000).max(30000).default(10000),
  ),
  GEMINI_PATIENT_DAILY_LIMIT: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.coerce.number().int().min(1).max(1000).default(5),
  ),
  GEMINI_GLOBAL_DAILY_LIMIT: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.coerce.number().int().min(1).max(100000).default(30),
  ),
});

export interface GeminiConfig {
  apiKey: string | undefined;
  model: string;
  timeoutMs: number;
  patientDailyLimit: number;
  globalDailyLimit: number;
}

export function getGeminiConfig(): GeminiConfig {
  loadDotenv({ quiet: true });
  const result = geminiConfigSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error("Gemini configuration is invalid: GEMINI_API_KEY, GEMINI_MODEL, or GEMINI_TIMEOUT_MS.");
  }

  return {
    apiKey: result.data.GEMINI_API_KEY,
    model: result.data.GEMINI_MODEL,
    timeoutMs: result.data.GEMINI_TIMEOUT_MS,
    patientDailyLimit: result.data.GEMINI_PATIENT_DAILY_LIMIT,
    globalDailyLimit: result.data.GEMINI_GLOBAL_DAILY_LIMIT,
  };
}

const smtpConfigSchema = z.object({
  SMTP_HOST: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).max(255).optional(),
  ),
  SMTP_PORT: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.coerce.number().int().min(1).max(65535).default(587),
  ),
  SMTP_SECURE: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  ),
  SMTP_USER: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  SMTP_PASSWORD: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().min(1).optional(),
  ),
  SMTP_FROM_EMAIL: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.email().optional(),
  ),
  SMTP_FROM_NAME: z.preprocess(
    (value) => (typeof value === "string" && !value.trim() ? undefined : value),
    z.string().trim().min(1).max(100).default("ProCare"),
  ),
});

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  fromEmail: string;
  fromName: string;
}

export function parseSmtpConfig(
  environment: Record<string, string | undefined> = process.env,
): SmtpConfig | undefined {
  const result = smtpConfigSchema.safeParse(environment);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`SMTP configuration is invalid: ${fields.join(", ")}.`);
  }

  const {
    SMTP_HOST: host,
    SMTP_PORT: port,
    SMTP_SECURE: secure,
    SMTP_USER: user,
    SMTP_PASSWORD: password,
    SMTP_FROM_EMAIL: fromEmail,
    SMTP_FROM_NAME: fromName,
  } = result.data;
  const anySmtpSetting = Boolean(host || user || password || fromEmail);
  if (!anySmtpSetting) return undefined;
  if (!host || !fromEmail || Boolean(user) !== Boolean(password)) {
    throw new Error("SMTP configuration is incomplete: SMTP_HOST, SMTP_FROM_EMAIL, SMTP_USER, or SMTP_PASSWORD.");
  }

  return {
    host,
    port,
    secure: secure ?? port === 465,
    ...(user ? { user } : {}),
    ...(password ? { password } : {}),
    fromEmail,
    fromName,
  };
}

export function getSmtpConfig(): SmtpConfig | undefined {
  loadDotenv({ quiet: true });
  return parseSmtpConfig();
}

const rateLimitConfigSchema = z.object({
  RATE_LIMIT_AUTH_DEFAULT_MAX: z.coerce.number().int().min(1).max(10000).default(100),
  RATE_LIMIT_AUTH_DEFAULT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(10),
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().min(1).max(10000).default(5),
  RATE_LIMIT_LOGIN_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(60),
  RATE_LIMIT_REGISTER_MAX: z.coerce.number().int().min(1).max(10000).default(5),
  RATE_LIMIT_REGISTER_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  RATE_LIMIT_PASSWORD_RESET_MAX: z.coerce.number().int().min(1).max(10000).default(3),
  RATE_LIMIT_PASSWORD_RESET_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  RATE_LIMIT_PASSWORD_RESET_RECIPIENT_MAX: z.coerce.number().int().min(1).max(10000).default(3),
  RATE_LIMIT_PASSWORD_RESET_RECIPIENT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  RATE_LIMIT_CHANGE_PASSWORD_MAX: z.coerce.number().int().min(1).max(10000).default(5),
  RATE_LIMIT_CHANGE_PASSWORD_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(60),
  RATE_LIMIT_VERIFICATION_RESEND_MAX: z.coerce.number().int().min(1).max(10000).default(3),
  RATE_LIMIT_VERIFICATION_RESEND_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  RATE_LIMIT_DOCTOR_SEARCH_MAX: z.coerce.number().int().min(1).max(10000).default(60),
  RATE_LIMIT_DOCTOR_SEARCH_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(60),
  RATE_LIMIT_CONTACT_TICKET_MAX: z.coerce.number().int().min(1).max(10000).default(5),
  RATE_LIMIT_CONTACT_TICKET_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  RATE_LIMIT_AVATAR_UPLOAD_MAX: z.coerce.number().int().min(1).max(10000).default(5),
  RATE_LIMIT_MEDICAL_DOCUMENT_UPLOAD_MAX: z.coerce.number().int().min(1).max(10000).default(10),
  RATE_LIMIT_MEDICAL_DOCUMENT_UPLOAD_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86400)
    .default(900),
  RATE_LIMIT_AVATAR_UPLOAD_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
});

export interface RateLimitConfig {
  authDefault: { max: number; windowSeconds: number };
  login: { max: number; windowSeconds: number };
  registration: { max: number; windowSeconds: number };
  passwordReset: { max: number; windowSeconds: number };
  changePassword: { max: number; windowSeconds: number };
  passwordResetRecipient: { max: number; windowSeconds: number };
  verificationResend: { max: number; windowSeconds: number };
  doctorSearch: { max: number; windowSeconds: number };
  contactTicket: { max: number; windowSeconds: number };
  avatarUpload: { max: number; windowSeconds: number };
  medicalDocumentUpload: { max: number; windowSeconds: number };
}

export function parseRateLimitConfig(
  environment: Record<string, string | undefined> = process.env,
): RateLimitConfig {
  const result = rateLimitConfigSchema.safeParse(environment);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Rate limit configuration missing or invalid: ${fields.join(", ")}.`);
  }

  return {
    authDefault: {
      max: result.data.RATE_LIMIT_AUTH_DEFAULT_MAX,
      windowSeconds: result.data.RATE_LIMIT_AUTH_DEFAULT_WINDOW_SECONDS,
    },
    login: {
      max: result.data.RATE_LIMIT_LOGIN_MAX,
      windowSeconds: result.data.RATE_LIMIT_LOGIN_WINDOW_SECONDS,
    },
    registration: {
      max: result.data.RATE_LIMIT_REGISTER_MAX,
      windowSeconds: result.data.RATE_LIMIT_REGISTER_WINDOW_SECONDS,
    },
    passwordReset: {
      max: result.data.RATE_LIMIT_PASSWORD_RESET_MAX,
      windowSeconds: result.data.RATE_LIMIT_PASSWORD_RESET_WINDOW_SECONDS,
    },
    changePassword: {
      max: result.data.RATE_LIMIT_CHANGE_PASSWORD_MAX,
      windowSeconds: result.data.RATE_LIMIT_CHANGE_PASSWORD_WINDOW_SECONDS,
    },
    passwordResetRecipient: {
      max: result.data.RATE_LIMIT_PASSWORD_RESET_RECIPIENT_MAX,
      windowSeconds: result.data.RATE_LIMIT_PASSWORD_RESET_RECIPIENT_WINDOW_SECONDS,
    },
    verificationResend: {
      max: result.data.RATE_LIMIT_VERIFICATION_RESEND_MAX,
      windowSeconds: result.data.RATE_LIMIT_VERIFICATION_RESEND_WINDOW_SECONDS,
    },
    doctorSearch: {
      max: result.data.RATE_LIMIT_DOCTOR_SEARCH_MAX,
      windowSeconds: result.data.RATE_LIMIT_DOCTOR_SEARCH_WINDOW_SECONDS,
    },
    contactTicket: {
      max: result.data.RATE_LIMIT_CONTACT_TICKET_MAX,
      windowSeconds: result.data.RATE_LIMIT_CONTACT_TICKET_WINDOW_SECONDS,
    },
    avatarUpload: {
      max: result.data.RATE_LIMIT_AVATAR_UPLOAD_MAX,
      windowSeconds: result.data.RATE_LIMIT_AVATAR_UPLOAD_WINDOW_SECONDS,
    },
    medicalDocumentUpload: {
      max: result.data.RATE_LIMIT_MEDICAL_DOCUMENT_UPLOAD_MAX,
      windowSeconds: result.data.RATE_LIMIT_MEDICAL_DOCUMENT_UPLOAD_WINDOW_SECONDS,
    },
  };
}

export function getRateLimitConfig(): RateLimitConfig {
  loadDotenv({ quiet: true });
  return parseRateLimitConfig();
}

const demoSeedConfigSchema = z.object({
  DEMO_MONGODB_URI: z.string().trim().regex(/^mongodb(?:\+srv)?:\/\//),
  DEMO_MONGODB_ALLOWED_HOST: z.string().trim().min(1).max(253),
  DEMO_MONGODB_DB_NAME: z.literal("procare_demo"),
  DEMO_BETTER_AUTH_SECRET: z.string().min(32),
  DEMO_BETTER_AUTH_URL: z.url(),
  DEMO_ADMIN_EMAIL: z.email(),
  DEMO_ADMIN_PASSWORD: z.string().min(8),
  DEMO_OPERATOR_PASSWORD: z.string().min(8),
  DEMO_PATIENT_PASSWORD: z.string().min(8),
  DEMO_DOCTOR_PASSWORD: z.string().min(8),
  DEMO_SEED_CONFIRM: z.string().optional(),
  NODE_ENV: z.string().optional(),
});

export interface DemoSeedConfig {
  mongodbUri: string;
  databaseName: "procare_demo";
  betterAuthSecret: string;
  betterAuthUrl: string;
  adminEmail: string;
  adminPassword: string;
  operatorPassword: string;
  patientPassword: string;
  doctorPassword: string;
  confirmation: string | undefined;
}

export function parseDemoSeedConfig(
  environment: Record<string, string | undefined> = process.env,
): DemoSeedConfig {
  const parsed = demoSeedConfigSchema.safeParse(environment);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Demo seed configuration missing or invalid: ${fields.join(", ")}.`);
  }

  if (parsed.data.NODE_ENV === "production") {
    throw new Error("Demo seeding is disabled when NODE_ENV is production.");
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(parsed.data.DEMO_MONGODB_URI);
  } catch {
    throw new Error("Demo MongoDB URI is invalid.");
  }

  const normalizeHost = (host: string) =>
    host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const targetHost = normalizeHost(targetUrl.hostname);
  const approvedHost = normalizeHost(parsed.data.DEMO_MONGODB_ALLOWED_HOST);
  if (targetUrl.pathname !== "/procare_demo") {
    throw new Error("Demo MongoDB URI must explicitly include the procare_demo database path.");
  }

  const looksLikeProduction = /(^|[.-])(prod|production)([.-]|$)/.test(targetHost);
  if (looksLikeProduction) {
    throw new Error("Demo seeding is disabled for production-looking MongoDB hosts.");
  }
  if (targetHost !== approvedHost) {
    throw new Error("Demo MongoDB host does not match the exact approved host.");
  }

  return {
    mongodbUri: parsed.data.DEMO_MONGODB_URI,
    databaseName: parsed.data.DEMO_MONGODB_DB_NAME,
    betterAuthSecret: parsed.data.DEMO_BETTER_AUTH_SECRET,
    betterAuthUrl: parsed.data.DEMO_BETTER_AUTH_URL,
    adminEmail: parsed.data.DEMO_ADMIN_EMAIL.trim().toLowerCase(),
    adminPassword: parsed.data.DEMO_ADMIN_PASSWORD,
    operatorPassword: parsed.data.DEMO_OPERATOR_PASSWORD,
    patientPassword: parsed.data.DEMO_PATIENT_PASSWORD,
    doctorPassword: parsed.data.DEMO_DOCTOR_PASSWORD,
    confirmation: parsed.data.DEMO_SEED_CONFIRM,
  };
}

export function getDemoSeedConfig(): DemoSeedConfig {
  loadDotenv({ quiet: true });
  // Demo seeder-ও API-র মতো একই DNS resolver initialization পায় (SRV lookup fix)।
  applyConfiguredDnsServers(process.env.MONGODB_DNS_SERVERS);
  return parseDemoSeedConfig();
}

// ───────────────────────────────────────────────
// Main-database assignment seed config (procare_db)
// ───────────────────────────────────────────────

const mainSeedConfigSchema = z.object({
  MONGODB_URI: z.string().trim().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_DB_NAME: z.literal("procare_db"),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  ADMIN_EMAIL: z.email(),
  ADMIN_PASSWORD: z.string().min(8),
  // Dry-run-এ password লাগে না; apply-এর আগে seed-main script আলাদা করে যাচাই করে।
  MAIN_SEED_OPERATOR_PASSWORD: z.string().min(8).optional(),
  MAIN_SEED_PATIENT_PASSWORD: z.string().min(8).optional(),
  MAIN_SEED_DOCTOR_PASSWORD: z.string().min(8).optional(),
  MAIN_SEED_CONFIRM: z.string().optional(),
  NODE_ENV: z.string().optional(),
});

export interface MainSeedConfig {
  mongodbUri: string;
  databaseName: "procare_db";
  betterAuthSecret: string;
  betterAuthUrl: string;
  adminEmail: string;
  adminPassword: string;
  operatorPassword: string | undefined;
  patientPassword: string | undefined;
  doctorPassword: string | undefined;
  confirmation: string | undefined;
}

/**
 * Main application database (procare_db) assignment seed config।
 * Demo seeder-এর safety guard অপরিবর্তিত; এখানে exact DB name ও explicit confirmation যাচাই হয়।
 */
export function parseMainSeedConfig(
  environment: Record<string, string | undefined> = process.env,
): MainSeedConfig {
  const parsed = mainSeedConfigSchema.safeParse(environment);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Main seed configuration missing or invalid: ${fields.join(", ")}.`);
  }

  if (parsed.data.NODE_ENV === "production") {
    throw new Error("Main database seeding is disabled when NODE_ENV is production.");
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(parsed.data.MONGODB_URI);
  } catch {
    throw new Error("Main MongoDB URI is invalid.");
  }

  // URI path হয় খালি ("/") নয়তো exact "/procare_db" হতে হবে; অন্য কোনো DB path গ্রহণযোগ্য নয়।
  if (targetUrl.pathname !== "/" && targetUrl.pathname !== "/procare_db") {
    throw new Error("Main MongoDB URI must target the procare_db database path.");
  }

  return {
    mongodbUri: parsed.data.MONGODB_URI,
    databaseName: parsed.data.MONGODB_DB_NAME,
    betterAuthSecret: parsed.data.BETTER_AUTH_SECRET,
    betterAuthUrl: parsed.data.BETTER_AUTH_URL,
    adminEmail: parsed.data.ADMIN_EMAIL.trim().toLowerCase(),
    adminPassword: parsed.data.ADMIN_PASSWORD,
    operatorPassword: parsed.data.MAIN_SEED_OPERATOR_PASSWORD,
    patientPassword: parsed.data.MAIN_SEED_PATIENT_PASSWORD,
    doctorPassword: parsed.data.MAIN_SEED_DOCTOR_PASSWORD,
    confirmation: parsed.data.MAIN_SEED_CONFIRM,
  };
}

export function getMainSeedConfig(): MainSeedConfig {
  loadDotenv({ quiet: true });
  applyConfiguredDnsServers(process.env.MONGODB_DNS_SERVERS);
  return parseMainSeedConfig();
}
// ───────────────────────────────────────────────
// Medical document storage & scanner configuration
// ───────────────────────────────────────────────

/**
 * `.env.example`-এ ফাঁকা placeholder (যেমন `MEDICAL_STORAGE_S3_BUCKET=`) থাকলে
 * সেটি `undefined` হিসেবে গণ্য হবে — নাহলে optional field-ও validation-এ আটকে যায়।
 */
const blankToUndefined = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const optionalTrimmedString = z.preprocess(blankToUndefined, z.string().trim().min(1).optional());
const optionalUrl = z.preprocess(blankToUndefined, z.string().trim().url().optional());
const optionalBooleanFlag = z.preprocess(
  blankToUndefined,
  z
    .string()
    .trim()
    .transform((value) => value.toLowerCase() === "true")
    .optional(),
);
const optionalInt = (min: number, max: number) =>
  z.preprocess(blankToUndefined, z.coerce.number().int().min(min).max(max).optional());

const medicalStorageConfigSchema = z.object({
  MEDICAL_STORAGE_PROVIDER: z.preprocess(
    blankToUndefined,
    z.enum(["local", "s3", "r2"]).default("local"),
  ),
  MEDICAL_STORAGE_LOCAL_DIR: optionalTrimmedString,
  MEDICAL_STORAGE_S3_BUCKET: optionalTrimmedString,
  MEDICAL_STORAGE_S3_REGION: optionalTrimmedString,
  MEDICAL_STORAGE_S3_ENDPOINT: optionalUrl,
  MEDICAL_STORAGE_S3_ACCESS_KEY_ID: optionalTrimmedString,
  MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY: optionalTrimmedString,
  MEDICAL_STORAGE_S3_FORCE_PATH_STYLE: optionalBooleanFlag,
  MEDICAL_STORAGE_S3_SSE: z.preprocess(
    blankToUndefined,
    z.enum(["AES256", "aws:kms"]).optional(),
  ),
  MEDICAL_STORAGE_S3_KMS_KEY_ID: optionalTrimmedString,
  // Cloudflare R2 — account ID থেকে endpoint তৈরি হয় (region সবসময় "auto")।
  MEDICAL_STORAGE_R2_ACCOUNT_ID: optionalTrimmedString,
  MEDICAL_MAX_FILE_BYTES: optionalInt(1, 200 * 1024 * 1024),
  MEDICAL_MAX_PATIENT_BYTES: optionalInt(1, 2 * 1024 * 1024 * 1024),
  MEDICAL_SCANNER_PROVIDER: z.preprocess(
    blankToUndefined,
    z.enum(["clamav", "disabled"]).default("clamav"),
  ),
  MEDICAL_CLAMAV_HOST: optionalTrimmedString,
  MEDICAL_CLAMAV_PORT: optionalInt(1, 65535),
  MEDICAL_CLAMAV_TIMEOUT_MS: optionalInt(100, 120_000),
  MEDICAL_SCANNER_DEV_BYPASS: optionalBooleanFlag,
  // Database-backed credential encryption key (32-byte base64/hex)।
  MEDICAL_CONFIG_ENCRYPTION_KEY: optionalTrimmedString,
});

export type MedicalStorageConfig = z.infer<typeof medicalStorageConfigSchema>;

export function getMedicalStorageConfig(): MedicalStorageConfig {
  loadDotenv({ quiet: true });
  const result = medicalStorageConfigSchema.safeParse(process.env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Medical storage configuration is invalid: ${fields.join(", ")}.`);
  }
  return result.data;
}

export function isProductionEnvironment(): boolean {
  return process.env.NODE_ENV === "production";
}
