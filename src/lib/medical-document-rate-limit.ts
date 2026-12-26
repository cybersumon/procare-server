import type { Request, RequestHandler } from "express";

import {
  createAccountRateLimitPolicy,
  createRateLimitMiddleware,
  getConfiguredRateLimitConfig,
  type RateLimitConsumer,
} from "./rate-limits.js";

/**
 * Medical document upload rate limit (Phase 16B.4.2)।
 * Account-scoped — একই patient অল্প সময়ে অনেক upload করতে পারবে না।
 * Default: 10 upload / 15 মিনিট (env দিয়ে পরিবর্তনযোগ্য)।
 */

let consumerOverride: RateLimitConsumer | null = null;

/** শুধু test-এর জন্য rate limit consumer override — production-এ কখনো ব্যবহার হয় না। */
export function setMedicalDocumentRateLimitConsumerForTests(
  consumer: RateLimitConsumer | null,
): void {
  consumerOverride = consumer;
}

const resolvePolicy = (request: Request) =>
  createAccountRateLimitPolicy(
    request.authUser?.id,
    "medical-document-upload",
    getConfiguredRateLimitConfig().medicalDocumentUpload,
  );

const defaultMiddleware = createRateLimitMiddleware(resolvePolicy);

/**
 * প্রতি request-এ delegate করে, যাতে test-এ consumer override কার্যকর হয়।
 * Production-এ সবসময় default Mongo-backed consumer চলে।
 */
export const medicalDocumentUploadRateLimit: RequestHandler = (request, response, next) => {
  if (!consumerOverride) {
    void defaultMiddleware(request, response, next);
    return;
  }
  const overrideMiddleware = createRateLimitMiddleware(resolvePolicy, consumerOverride);
  void overrideMiddleware(request, response, next);
};
