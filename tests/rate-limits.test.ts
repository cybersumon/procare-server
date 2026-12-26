import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import express, { type Request } from "express";
import cors from "cors";
import type { Db, Document } from "mongodb";

import app, { createCorsOptions } from "../src/index.js";
import { parseRateLimitConfig } from "../src/config/env.js";
import {
  consumeRateLimit,
  applyIpRateLimitPolicy,
  createAccountRateLimitPolicy,
  createEmailVerificationRecipientKey,
  createRateLimitMiddleware,
  getTrustedClientIp,
  resolveAuthRateLimitPolicy,
} from "../src/lib/rate-limits.js";

type FakeCounter = Record<string, unknown> & { _id: string };

function evaluateExpression(expression: unknown, document: FakeCounter): unknown {
  if (typeof expression === "string" && expression.startsWith("$")) {
    return document[expression.slice(1)];
  }
  if (expression instanceof Date || expression === null || typeof expression !== "object") {
    return expression;
  }
  if (Array.isArray(expression)) {
    return expression.map((item) => evaluateExpression(item, document));
  }

  const [operator, operands] = Object.entries(expression)[0] ?? [];
  if (!operator) throw new Error("Unsupported empty MongoDB expression.");
  const values = Array.isArray(operands) ? operands : [];

  switch (operator) {
    case "$ifNull": {
      const value = evaluateExpression(values[0], document);
      return value === null || value === undefined
        ? evaluateExpression(values[1], document)
        : value;
    }
    case "$lte": {
      const left = evaluateExpression(values[0], document);
      const right = evaluateExpression(values[1], document);
      const comparableLeft = left instanceof Date ? left.getTime() : left;
      const comparableRight = right instanceof Date ? right.getTime() : right;
      return typeof comparableLeft === "number" && typeof comparableRight === "number"
        ? comparableLeft <= comparableRight
        : false;
    }
    case "$lt": {
      const left = evaluateExpression(values[0], document);
      const right = evaluateExpression(values[1], document);
      return typeof left === "number" && typeof right === "number" ? left < right : false;
    }
    case "$cond": {
      const condition = evaluateExpression(values[0], document);
      return evaluateExpression(condition ? values[1] : values[2], document);
    }
    case "$add": {
      const left = evaluateExpression(values[0], document);
      const right = evaluateExpression(values[1], document);
      if (typeof left !== "number" || typeof right !== "number") {
        throw new Error("Unsupported MongoDB $add operands.");
      }
      return left + right;
    }
    default:
      throw new Error(`Unsupported MongoDB expression: ${operator}`);
  }
}

function createInMemoryDb() {
  const counters = new Map<string, FakeCounter>();
  let createdIndexes = 0;
  const collection = {
    createIndex: async () => {
      createdIndexes += 1;
      return "rate_limit_expiry_ttl";
    },
    findOneAndUpdate: async (
      filter: { _id: string },
      pipeline: Document[],
    ): Promise<FakeCounter> => {
      const current = counters.get(filter._id) ?? { _id: filter._id };
      const setStage = pipeline[0] as { $set: Record<string, unknown> };
      const updated: FakeCounter = { _id: filter._id };
      for (const [field, value] of Object.entries(setStage.$set)) {
        updated[field] = evaluateExpression(value, current);
      }
      counters.set(filter._id, updated);
      return { ...updated };
    },
  };
  const db = { collection: () => collection } as unknown as Db;
  return { db, counters, get createdIndexes() { return createdIndexes; } };
}

function listen(serverApp: express.Express): Promise<ReturnType<typeof serverApp.listen>> {
  const server = serverApp.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => server);
}

test("rate limit configuration applies the required defaults and validates overrides", () => {
  const defaults = parseRateLimitConfig({});
  assert.deepEqual(defaults.login, { max: 5, windowSeconds: 60 });
  assert.deepEqual(defaults.registration, { max: 5, windowSeconds: 900 });
  assert.deepEqual(defaults.passwordReset, { max: 3, windowSeconds: 900 });
  assert.deepEqual(defaults.changePassword, { max: 5, windowSeconds: 60 });
  assert.deepEqual(defaults.verificationResend, { max: 3, windowSeconds: 900 });
  assert.deepEqual(defaults.doctorSearch, { max: 60, windowSeconds: 60 });
  assert.deepEqual(defaults.contactTicket, { max: 5, windowSeconds: 900 });
  assert.deepEqual(defaults.avatarUpload, { max: 5, windowSeconds: 900 });

  const overridden = parseRateLimitConfig({
    RATE_LIMIT_LOGIN_MAX: "8",
    RATE_LIMIT_LOGIN_WINDOW_SECONDS: "120",
  });
  assert.deepEqual(overridden.login, { max: 8, windowSeconds: 120 });
  assert.throws(() => parseRateLimitConfig({ RATE_LIMIT_LOGIN_MAX: "0" }), /RATE_LIMIT_LOGIN_MAX/);
});

test("Mongo rate counters enforce limits atomically and reuse a TTL index", async () => {
  const memory = createInMemoryDb();
  const rule = { max: 3, windowSeconds: 60 };
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () =>
      consumeRateLimit(memory.db, "login:ip:203.0.113.25", rule),
    ),
  );

  assert.equal(outcomes.filter((outcome) => outcome.allowed).length, 3);
  assert.equal(outcomes.filter((outcome) => !outcome.allowed).length, 7);
  assert.equal(memory.counters.size, 1);
  assert.equal(memory.createdIndexes, 1);
  assert.equal([...memory.counters.keys()][0]?.includes("203.0.113.25"), false);
});

test("expired Mongo counters reset at the boundary and return a bounded retry delay", async () => {
  const { db } = createInMemoryDb();
  const rule = { max: 1, windowSeconds: 60 };
  const start = new Date("2026-03-01T00:00:00.000Z");

  assert.deepEqual(
    await consumeRateLimit(db, "doctor-search:ip:198.51.100.8", rule, start),
    { allowed: true, retryAfterSeconds: 60 },
  );
  assert.deepEqual(
    await consumeRateLimit(db, "doctor-search:ip:198.51.100.8", rule, new Date(start.getTime() + 59_000)),
    { allowed: false, retryAfterSeconds: 1 },
  );
  assert.deepEqual(
    await consumeRateLimit(db, "doctor-search:ip:198.51.100.8", rule, new Date(start.getTime() + 60_000)),
    { allowed: true, retryAfterSeconds: 60 },
  );
});

test("trusted client IP ignores forwarded headers outside Vercel and rejects ambiguous proxies", () => {
  const request = {
    headers: { "x-forwarded-for": "203.0.113.25" },
    socket: { remoteAddress: "198.51.100.10" },
  } as unknown as Request;

  assert.equal(getTrustedClientIp(request, false), "198.51.100.10");
  assert.equal(getTrustedClientIp(request, true), "203.0.113.25");
  assert.equal(
    getTrustedClientIp(
      {
        headers: { "x-forwarded-for": "203.0.113.25, 198.51.100.10" },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as Request,
      true,
    ),
    null,
  );
  assert.equal(
    getTrustedClientIp(
      {
        headers: {},
        socket: { remoteAddress: "::ffff:198.51.100.10" },
      } as unknown as Request,
      false,
    ),
    "198.51.100.10",
  );
});

test("email verification recipient limits use a normalized, isolated key", () => {
  assert.equal(
    createEmailVerificationRecipientKey("  Patient@Example.test "),
    "email-verification:recipient:patient@example.test",
  );
  assert.throws(() => createEmailVerificationRecipientKey("  "), /recipient/i);
});

test("auth policies isolate strict endpoints while retaining the OAuth callback baseline", () => {
  const config = parseRateLimitConfig({});
  const login = resolveAuthRateLimitPolicy("POST", "/sign-in/email", "203.0.113.25", config);
  const registration = resolveAuthRateLimitPolicy("POST", "/sign-up/email", "203.0.113.25", config);
  const oauthCallback = resolveAuthRateLimitPolicy(
    "GET",
    "/callback/google",
    "203.0.113.25",
    config,
  );
  const reset = resolveAuthRateLimitPolicy(
    "POST",
    "/request-password-reset",
    "203.0.113.25",
    config,
  );
  const resend = resolveAuthRateLimitPolicy(
    "POST",
    "/send-verification-email",
    "203.0.113.25",
    config,
  );
  const changePassword = resolveAuthRateLimitPolicy(
    "POST",
    "/change-password",
    "203.0.113.25",
    config,
  );

  assert.deepEqual(login.rule, { max: 5, windowSeconds: 60 });
  assert.deepEqual(registration.rule, { max: 5, windowSeconds: 900 });
  assert.deepEqual(reset.rule, { max: 3, windowSeconds: 900 });
  assert.deepEqual(changePassword.rule, { max: 5, windowSeconds: 60 });
  assert.deepEqual(resend.rule, { max: 3, windowSeconds: 900 });
  assert.deepEqual(oauthCallback.rule, { max: 100, windowSeconds: 10 });
  assert.notEqual(login.key, registration.key);

  const firstAvatarPolicy = createAccountRateLimitPolicy("account-1", "avatar-upload", config.avatarUpload);
  const secondAvatarPolicy = createAccountRateLimitPolicy("account-2", "avatar-upload", config.avatarUpload);
  assert.notEqual(firstAvatarPolicy.key, secondAvatarPolicy.key);
});

test("rate limit middleware returns HTTP 429 with Retry-After", async (context) => {
  const testApp = express();
  testApp.post(
    "/limited",
    createRateLimitMiddleware(
      () => ({ key: "login:ip:203.0.113.25", rule: { max: 1, windowSeconds: 60 } }),
      async () => ({ allowed: false, retryAfterSeconds: 23 }),
    ),
    (_request, response) => response.sendStatus(204),
  );
  const server = await listen(testApp);

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/limited`, { method: "POST" });

  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "23");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("public doctor read limits are IP-scoped and return 429 without trusting spoofed headers", async (context) => {
  const testApp = express();
  const observedKeys: string[] = [];
  const rule = parseRateLimitConfig({}).doctorSearch;
  const scopes = ["doctor-profile", "doctor-reviews", "doctor-slots"];

  for (const scope of scopes) {
    testApp.get(`/${scope}`, async (request, response, next) => {
      try {
        const allowed = await applyIpRateLimitPolicy(
          response,
          request,
          scope,
          rule,
          async (key) => {
            observedKeys.push(key);
            return { allowed: false, retryAfterSeconds: 19 };
          },
          false,
        );
        if (allowed) response.sendStatus(204);
      } catch (error) {
        next(error);
      }
    });
  }

  const server = await listen(testApp);
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (const scope of scopes) {
    const response = await fetch(`http://127.0.0.1:${address.port}/${scope}`, {
      headers: { "X-Forwarded-For": "203.0.113.99" },
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "19");
  }

  assert.equal(observedKeys.length, scopes.length);
  assert.ok(observedKeys.every((key) => key.includes(":ip:127.0.0.1")));
  assert.ok(observedKeys.every((key) => !key.includes("203.0.113.99")));
  assert.equal(new Set(observedKeys).size, scopes.length);
});

test("CORS exposes Retry-After only to the configured frontend", async (context) => {
  const allowedOrigin = "https://frontend.example.test";
  const testApp = express();
  testApp.use(cors(createCorsOptions(() => allowedOrigin)));
  testApp.get("/limited", (_request, response) => {
    response.set("Retry-After", "17").status(429).json({ success: false });
  });
  const server = await listen(testApp);

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/limited`;
  const allowedResponse = await fetch(baseUrl, { headers: { Origin: allowedOrigin } });
  assert.equal(allowedResponse.headers.get("access-control-allow-origin"), allowedOrigin);
  assert.equal(allowedResponse.headers.get("access-control-expose-headers"), "Retry-After");

  const rejectedResponse = await fetch(baseUrl, {
    headers: { Origin: "https://untrusted.example.test" },
  });
  assert.equal(rejectedResponse.headers.get("access-control-allow-origin"), null);
});

test("health and SSLCommerz callbacks remain outside the feature rate limits", async (context) => {
  const server = await listen(app);

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const healthResponse = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthResponse.status, 200);

  for (const callback of ["success", "fail", "cancel", "ipn"]) {
    // `Accept: application/json` দিলে callback redirect না করে JSON রেসপন্স দেয়
    // (sendCallbackOutcome-এর ডকুমেন্টেড আচরণ)। এতে test frontend server-এর
    // উপর নির্ভরশীল থাকে না — redirect follow করে CLIENT_URL-এ যাওয়ার দরকার নেই।
    const response = await fetch(`${baseUrl}/api/payments/${callback}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
      redirect: "manual",
    });
    assert.notEqual(response.status, 429, callback);
    assert.equal(response.headers.has("retry-after"), false, callback);
    // Callback গুলো redirect (303) নয়, বরং JSON রেসপন্স দেয়।
    assert.equal(response.status, 400, callback);
  }
});
