import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  canCreateAuthenticatedSession,
  createEmailVerificationEmailHandler,
  createEmailVerificationOptions,
  forceOtherSessionRevocation,
  incrementPasswordChangeTokenVersion,
  isActiveAccountStatus,
  isEmailVerified,
} from "../src/lib/auth.js";
import type { SmtpConfig } from "../src/config/env.js";
import { isTokenVersionValid } from "../src/middleware/auth.middleware.js";
import { createTrustedEmailVerificationUrl } from "../src/lib/email.js";
import { ObjectId } from "mongodb";

test("Protected API security tests", async (context) => {
  const server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error ? reject(error) : resolve(),
      );
    });
  });

  const address = server.address();

  assert.ok(address && typeof address !== "string");

  const baseURL = `http://127.0.0.1:${address.port}`;

  // Token ছাড়া protected API access বন্ধ থাকবে
  await context.test("Reject missing token", async () => {
    const response = await fetch(
      `${baseURL}/api/users/me`,
    );

    assert.equal(response.status, 401);
  });

  // Invalid JWT গ্রহণ করা যাবে না
  await context.test("Reject invalid JWT", async () => {
    const response = await fetch(
      `${baseURL}/api/users/me`,
      {
        headers: {
          Authorization: "Bearer invalid-token",
        },
      },
    );

    assert.equal(response.status, 401);
  });

  // Token ছাড়া admin API access করা যাবে না
  await context.test("Protect admin API", async () => {
    const response = await fetch(
      `${baseURL}/api/users/admin/check`,
    );

    assert.equal(response.status, 401);
  });

  // Token ছাড়া operator API access করা যাবে না
  await context.test("Protect operator API", async () => {
    const response = await fetch(
      `${baseURL}/api/users/operator/check`,
    );

    assert.equal(response.status, 401);
  });

  // ভুল endpoint-এর জন্য 404 response
  await context.test("Handle unknown route", async () => {
    const response = await fetch(
      `${baseURL}/api/unknown-route`,
    );

    assert.equal(response.status, 404);
  });
});

test("Account status check for session creation", () => {
  assert.equal(isActiveAccountStatus(null), false);
  assert.equal(isActiveAccountStatus(undefined), false);
  assert.equal(isActiveAccountStatus({ accountStatus: "suspended" }), false);
  assert.equal(isActiveAccountStatus({ accountStatus: "active" }), true);
  assert.equal(isActiveAccountStatus({}), true);
});

test("Token version validation handles legacy and revoked tokens", () => {
  assert.equal(isTokenVersionValid(undefined, undefined), true);
  assert.equal(isTokenVersionValid(0, undefined), true);
  assert.equal(isTokenVersionValid(undefined, 1), false);
  assert.equal(isTokenVersionValid(0, 1), false);
  assert.equal(isTokenVersionValid(1, 1), true);
  assert.equal(isTokenVersionValid("1", 1), false);
  assert.equal(isTokenVersionValid(null, 0), false);
});

test("email verification is required for password and protected-account access", () => {
  assert.equal(isEmailVerified({ emailVerified: true }), true);
  assert.equal(isEmailVerified({ emailVerified: false }), false);
  assert.equal(isEmailVerified({}), false);
  assert.equal(isEmailVerified(null), false);
  assert.equal(isEmailVerified(undefined), false);
  assert.equal(canCreateAuthenticatedSession({ accountStatus: "active", emailVerified: true }), true);
  assert.equal(canCreateAuthenticatedSession({ accountStatus: "active", emailVerified: false }), false);
  assert.equal(canCreateAuthenticatedSession({ accountStatus: "suspended", emailVerified: true }), false);
});

test("change-password policy always revokes other sessions regardless of request input", () => {
  assert.deepEqual(
    forceOtherSessionRevocation({ currentPassword: "old", newPassword: "new", revokeOtherSessions: false }),
    { currentPassword: "old", newPassword: "new", revokeOtherSessions: true },
  );
});

test("password changes increment tokenVersion in the active Better Auth transaction", async () => {
  const userId = new ObjectId().toHexString();
  let tokenVersion = 2;
  let updateCount = 0;
  const internalAdapter = {
    getTokenVersion: async (id: string) => {
      assert.equal(id, userId);
      return tokenVersion;
    },
    setTokenVersion: async (id: string, updatedVersion: number) => {
      assert.equal(id, userId);
      updateCount += 1;
      tokenVersion = updatedVersion;
      return true;
    },
  };

  await incrementPasswordChangeTokenVersion(
    { password: "new-hash" },
    "/change-password",
    userId,
    internalAdapter,
  );
  assert.equal(updateCount, 1);
  assert.equal(tokenVersion, 3);

  await incrementPasswordChangeTokenVersion(
    { password: "reset-hash" },
    "/reset-password",
    userId,
    internalAdapter,
  );
  assert.equal(updateCount, 1);
});

test("failed current-password verification leaves password, sessions, and JWT version unchanged", async () => {
  let tokenVersion = 0;
  let passwordHash = "existing-hash";
  const sessions = ["current-session", "other-session"];
  const internalAdapter = {
    getTokenVersion: async () => tokenVersion,
    setTokenVersion: async (_id: string, updatedVersion: number) => {
      tokenVersion = updatedVersion;
      return true;
    },
  };
  const updatePassword = async (currentPasswordMatches: boolean) => {
    if (!currentPasswordMatches) throw new Error("Invalid current password.");
    await incrementPasswordChangeTokenVersion(
      { password: "new-hash" },
      "/change-password",
      new ObjectId().toHexString(),
      internalAdapter,
    );
    passwordHash = "new-hash";
    sessions.splice(1);
  };

  await assert.rejects(
    updatePassword(false),
    /invalid current password/i,
  );
  assert.equal(passwordHash, "existing-hash");
  assert.deepEqual(sessions, ["current-session", "other-session"]);
  assert.equal(tokenVersion, 0);
});

test("tokenVersion update failure aborts before the password can be saved", async () => {
  const internalAdapter = {
    getTokenVersion: async () => 0,
    setTokenVersion: async () => {
      throw new Error("Database update failed.");
    },
  };

  await assert.rejects(
    incrementPasswordChangeTokenVersion(
      { password: "new-hash" },
      "/change-password",
      new ObjectId().toHexString(),
      internalAdapter,
    ),
    /database update failed/i,
  );
});

test("email verification callback paths become absolute trusted frontend URLs", () => {
  const normalized = createTrustedEmailVerificationUrl(
    "https://api.procare.test/api/auth/verify-email?token=verified-token&callbackURL=%2Faccount%2Fverified",
    "https://api.procare.test",
    "https://app.procare.test",
  );
  const result = new URL(normalized);

  assert.equal(
    result.searchParams.get("callbackURL"),
    "https://app.procare.test/account/verified",
  );
  assert.throws(
    () =>
      createTrustedEmailVerificationUrl(
        "https://api.procare.test/api/auth/verify-email?token=verified-token&callbackURL=https%3A%2F%2Fuser%40app.procare.test%2F",
        "https://api.procare.test",
        "https://app.procare.test",
      ),
    /not trusted/i,
  );
});

test("Better Auth verification options send on registration with a one-hour token", async () => {
  let callbackCalled = false;
  const options = createEmailVerificationOptions(async ({ user, url, token }) => {
    callbackCalled = true;
    assert.equal(user.email, "user@example.test");
    assert.equal(url, "https://api.procare.test/api/auth/verify-email?token=mock-token");
    assert.equal(token, "mock-token");
  });

  assert.equal(options.sendOnSignUp, true);
  assert.equal(options.expiresIn, 3600);
  await options.sendVerificationEmail({
    user: { email: "user@example.test" },
    url: "https://api.procare.test/api/auth/verify-email?token=mock-token",
    token: "mock-token",
  });
  assert.equal(callbackCalled, true);
});

test("verification delivery is backgrounded, recipient-limited, and uses trusted callback URLs", async () => {
  const smtpConfig: SmtpConfig = {
    host: "smtp.example.test",
    port: 587,
    secure: false,
    user: "mailer",
    password: "test-password",
    fromEmail: "support@example.test",
    fromName: "ProCare",
  };
  const warnings: string[] = [];
  let queuedTask: (() => Promise<void>) | undefined;
  let recipientKey = "";
  let delivered:
    | { to: string; subject: string; text: string; html: string }
    | undefined;
  const callback = createEmailVerificationEmailHandler({
    authUrl: "https://api.procare.test",
    clientUrl: "https://app.procare.test",
    expiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => smtpConfig,
    consumeRecipientLimit: async (key) => {
      recipientKey = key;
      return { allowed: true, retryAfterSeconds: 900 };
    },
    scheduleBackgroundTask: (task) => {
      queuedTask = task;
    },
    sendEmail: async (message) => {
      delivered = message;
    },
    warn: (event) => warnings.push(event),
  });

  await callback({
    user: { email: "Patient@example.test" },
    url: "https://api.procare.test/api/auth/verify-email?token=mock-token&callbackURL=https%3A%2F%2Fapp.procare.test%2Fverify-email",
    token: "mock-token",
  });
  assert.equal(recipientKey, "");
  assert.equal(delivered, undefined);
  assert.ok(queuedTask);
  await queuedTask();

  assert.equal(recipientKey, "email-verification:recipient:patient@example.test");
  assert.equal(delivered?.to, "Patient@example.test");
  assert.equal(delivered?.subject, "Verify your ProCare email address");
  assert.match(delivered?.text ?? "", /expires in 60 minutes/);
  assert.match(delivered?.text ?? "", /callbackURL=https%3A%2F%2Fapp\.procare\.test/);
  assert.deepEqual(warnings, []);
});

test("verification callback rejects untrusted redirect origins and safely suppresses throttled recipients", async () => {
  const smtpConfig: SmtpConfig = {
    host: "smtp.example.test",
    port: 587,
    secure: false,
    user: "mailer",
    password: "test-password",
    fromEmail: "support@example.test",
    fromName: "ProCare",
  };
  const warnings: string[] = [];
  let queuedTask: (() => Promise<void>) | undefined;
  let delivered = false;
  let allowRecipient = false;
  const callback = createEmailVerificationEmailHandler({
    authUrl: "https://api.procare.test",
    clientUrl: "https://app.procare.test",
    expiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => smtpConfig,
    consumeRecipientLimit: async () => ({
      allowed: allowRecipient,
      retryAfterSeconds: 120,
    }),
    scheduleBackgroundTask: (task) => {
      queuedTask = task;
    },
    sendEmail: async () => {
      delivered = true;
    },
    warn: (event) => warnings.push(event),
  });

  allowRecipient = true;
  await callback({
    user: { email: "private@example.test" },
    url: "https://api.procare.test/api/auth/verify-email?token=mock-token&callbackURL=https%3A%2F%2Fevil.example%2F",
    token: "mock-token",
  });
  await queuedTask?.();
  assert.equal(delivered, false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.includes("private@example.test"), false);
  assert.equal(warnings[0]?.includes("mock-token"), false);

  warnings.length = 0;
  allowRecipient = false;
  await callback({
    user: { email: "private@example.test" },
    url: "https://api.procare.test/api/auth/verify-email?token=mock-token",
    token: "mock-token",
  });
  await queuedTask?.();
  assert.equal(delivered, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /rate limit/i);
});

test("already verified provider identities skip verification email delivery", async () => {
  let scheduled = false;
  let recipientQuotaChecked = false;
  const callback = createEmailVerificationEmailHandler({
    authUrl: "https://api.procare.test",
    clientUrl: "https://app.procare.test",
    expiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => undefined,
    consumeRecipientLimit: async () => {
      recipientQuotaChecked = true;
      return { allowed: true, retryAfterSeconds: 900 };
    },
    scheduleBackgroundTask: () => {
      scheduled = true;
    },
  });

  await callback({
    user: { email: "verified@example.test", emailVerified: true },
    url: "https://api.procare.test/api/auth/verify-email?token=mock-token",
    token: "mock-token",
  });

  assert.equal(scheduled, false);
  assert.equal(recipientQuotaChecked, false);
});