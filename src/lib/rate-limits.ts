import { createHash } from "node:crypto";
import { isIP } from "node:net";
import process from "node:process";

import type { Request, RequestHandler, Response } from "express";
import type { Db, Document } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getRateLimitConfig, type RateLimitConfig } from "../config/env.js";

const RATE_LIMIT_COLLECTION = "rate_limits";

export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitPolicy {
  key: string | null;
  rule: RateLimitRule;
}

export type RateLimitConsumer = (
  key: string,
  rule: RateLimitRule,
) => Promise<RateLimitDecision>;

type RateLimitPolicyResolver = (request: Request) => RateLimitPolicy | null;

interface RateLimitCounter extends Document {
  _id: string;
  count: number;
  expiresAt: Date;
  allowed: boolean;
  updatedAt: Date;
}

const indexSetupByDatabase = new WeakMap<Db, Promise<void>>();
let configuredRateLimitConfig: RateLimitConfig | undefined;

export function getConfiguredRateLimitConfig(): RateLimitConfig {
  configuredRateLimitConfig ??= getRateLimitConfig();
  return configuredRateLimitConfig;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

async function ensureRateLimitIndex(db: Db): Promise<void> {
  let indexSetup = indexSetupByDatabase.get(db);
  if (!indexSetup) {
    indexSetup = db
      .collection<RateLimitCounter>(RATE_LIMIT_COLLECTION)
      .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "rate_limit_expiry_ttl" })
      .then(() => undefined);
    indexSetupByDatabase.set(db, indexSetup);
  }

  try {
    await indexSetup;
  } catch (error) {
    if (indexSetupByDatabase.get(db) === indexSetup) {
      indexSetupByDatabase.delete(db);
    }
    throw error;
  }
}

function assertValidRateLimitRule(rule: RateLimitRule): void {
  if (
    !Number.isSafeInteger(rule.max) ||
    rule.max < 1 ||
    !Number.isSafeInteger(rule.windowSeconds) ||
    rule.windowSeconds < 1
  ) {
    throw new Error("Rate limit rule must have positive integer max and windowSeconds values.");
  }
}

export async function consumeRateLimit(
  db: Db,
  key: string,
  rule: RateLimitRule,
  now = new Date(),
): Promise<RateLimitDecision> {
  assertValidRateLimitRule(rule);
  await ensureRateLimitIndex(db);

  const hashedKey = createHash("sha256").update(key).digest("hex");
  const collection = db.collection<RateLimitCounter>(RATE_LIMIT_COLLECTION);
  const windowExpired = {
    $lte: [{ $ifNull: ["$expiresAt", now] }, now],
  };
  const previousCount = {
    $cond: [windowExpired, 0, { $ifNull: ["$count", 0] }],
  };
  const isAllowed = { $lt: [previousCount, rule.max] };
  const nextCount = {
    $cond: [isAllowed, { $add: [previousCount, 1] }, previousCount],
  };
  const nextWindowEnd = new Date(now.getTime() + rule.windowSeconds * 1000);
  const updatePipeline = [
    {
      $set: {
        count: nextCount,
        expiresAt: { $cond: [windowExpired, nextWindowEnd, "$expiresAt"] },
        allowed: isAllowed,
        updatedAt: now,
      },
    },
  ];

  let counter: RateLimitCounter | null;
  try {
    counter = await collection.findOneAndUpdate(
      { _id: hashedKey },
      updatePipeline,
      { upsert: true, returnDocument: "after", includeResultMetadata: false },
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;

    // প্রথম অনুরোধগুলো একই key insert করলে duplicate-key ফল দ্বিতীয় atomic update দিয়ে সামলাই।
    counter = await collection.findOneAndUpdate(
      { _id: hashedKey },
      updatePipeline,
      { upsert: true, returnDocument: "after", includeResultMetadata: false },
    );
  }

  if (!counter || !(counter.expiresAt instanceof Date) || typeof counter.allowed !== "boolean") {
    throw new Error("MongoDB did not return the updated rate limit counter.");
  }

  return {
    allowed: counter.allowed,
    retryAfterSeconds: Math.max(
      1,
      Math.ceil((counter.expiresAt.getTime() - now.getTime()) / 1000),
    ),
  };
}

async function consumeFromMongo(key: string, rule: RateLimitRule): Promise<RateLimitDecision> {
  const { db } = await getMongoConnection();
  return consumeRateLimit(db, key, rule);
}

function normalizeIpAddress(address: string): string | null {
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;

  let canonicalAddress: string;
  try {
    canonicalAddress = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }

  const halves = canonicalAddress.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missingGroups = 8 - left.length - right.length;
  if (missingGroups < 0 || (halves.length === 1 && missingGroups !== 0)) return null;

  const groups = [
    ...left,
    ...Array.from({ length: missingGroups }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;

  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const high = Number.parseInt(groups[6] ?? "", 16);
    const low = Number.parseInt(groups[7] ?? "", 16);
    if (Number.isNaN(high) || Number.isNaN(low)) return null;
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }

  return `${groups
    .slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":")}/64`;
}

export function getTrustedClientIp(
  request: Pick<Request, "headers" | "socket">,
  isVercelRuntime = process.env.VERCEL === "1",
): string | null {
  const candidate = isVercelRuntime
    ? request.headers["x-forwarded-for"]
    : request.socket.remoteAddress;

  if (typeof candidate !== "string" || candidate.includes(",")) return null;
  return normalizeIpAddress(candidate.trim());
}

export function createIpRateLimitPolicy(
  request: Pick<Request, "headers" | "socket">,
  scope: string,
  rule: RateLimitRule,
  isVercelRuntime = process.env.VERCEL === "1",
): RateLimitPolicy {
  const ipAddress = getTrustedClientIp(request, isVercelRuntime);
  return { key: ipAddress ? `${scope}:ip:${ipAddress}` : null, rule };
}

export function createAccountRateLimitPolicy(
  accountId: string | undefined,
  scope: string,
  rule: RateLimitRule,
): RateLimitPolicy {
  const normalizedAccountId = accountId?.trim();
  return {
    key: normalizedAccountId ? `${scope}:account:${normalizedAccountId}` : null,
    rule,
  };
}

export function createPasswordResetRecipientKey(email: string): string {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) throw new Error("Password reset recipient email is required.");
  return `password-reset:recipient:${normalizedEmail}`;
}

export function createEmailVerificationRecipientKey(email: string): string {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) throw new Error("Email verification recipient is required.");
  return `email-verification:recipient:${normalizedEmail}`;
}

export function resolveAuthRateLimitPolicy(
  method: string,
  path: string,
  clientIp: string | null,
  config: RateLimitConfig,
): RateLimitPolicy {
  const normalizedMethod = method.toUpperCase();
  const normalizedPath = `/${path.split("/").filter(Boolean).join("/")}`;
  const configuredRules: Record<string, { name: string; rule: RateLimitRule }> = {
    "POST /sign-in/email": { name: "login", rule: config.login },
    "POST /sign-up/email": { name: "registration", rule: config.registration },
    "POST /request-password-reset": { name: "password-reset", rule: config.passwordReset },
    "POST /change-password": { name: "change-password", rule: config.changePassword },
    "POST /send-verification-email": {
      name: "verification-resend",
      rule: config.verificationResend,
    },
  };
  const configured = configuredRules[`${normalizedMethod} ${normalizedPath}`];
  const name = configured?.name ?? "auth-default";
  const rule = configured?.rule ?? config.authDefault;

  return {
    key: clientIp
      ? `auth:${name}:${normalizedMethod}:${normalizedPath}:ip:${clientIp}`
      : null,
    rule,
  };
}

export function applyRateLimitPolicy(
  response: Response,
  policy: RateLimitPolicy,
  consume: RateLimitConsumer = consumeFromMongo,
): Promise<boolean> {
  if (!policy.key) {
    response
      .set("Cache-Control", "no-store")
      .status(503)
      .json({ success: false, message: "Rate limiting is temporarily unavailable." });
    return Promise.resolve(false);
  }

  return consume(policy.key, policy.rule).then((decision) => {
    if (decision.allowed) return true;

    response
      .set({
        "Cache-Control": "no-store",
        "Retry-After": String(decision.retryAfterSeconds),
      })
      .status(429)
      .json({ success: false, message: "Too many requests. Please retry later." });
    return false;
  });
}

export function applyIpRateLimitPolicy(
  response: Response,
  request: Pick<Request, "headers" | "socket">,
  scope: string,
  rule: RateLimitRule,
  consume: RateLimitConsumer = consumeFromMongo,
  isVercelRuntime = process.env.VERCEL === "1",
): Promise<boolean> {
  return applyRateLimitPolicy(
    response,
    createIpRateLimitPolicy(request, scope, rule, isVercelRuntime),
    consume,
  );
}

export function createRateLimitMiddleware(
  resolvePolicy: RateLimitPolicyResolver,
  consume: RateLimitConsumer = consumeFromMongo,
): RequestHandler {
  return async (request, response, next) => {
    try {
      const policy = resolvePolicy(request);
      if (!policy) {
        next();
        return;
      }

      if (await applyRateLimitPolicy(response, policy, consume)) next();
    } catch (error) {
      next(error);
    }
  };
}

export function createAuthRateLimitMiddleware(
  consume: RateLimitConsumer = consumeFromMongo,
): RequestHandler {
  return createRateLimitMiddleware((request) => {
    const config = getConfiguredRateLimitConfig();
    return resolveAuthRateLimitPolicy(
      request.method,
      request.path,
      getTrustedClientIp(request),
      config,
    );
  }, consume);
}
