import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId, type Db } from "mongodb";

import {
  createPasswordResetEmailAndPasswordOptions,
  incrementPasswordResetTokenVersion,
} from "../src/lib/auth.js";
import {
  createPasswordResetEmailHandler,
  flushBackgroundTasks,
  scheduleBackgroundTask,
  type BackgroundTaskRuntime,
} from "../src/lib/password-reset.js";
import { createSmtpTransportOptions } from "../src/lib/email.js";
import type { SmtpConfig } from "../src/config/env.js";

const smtpConfig: SmtpConfig = {
  host: "smtp.example.test",
  port: 587,
  secure: false,
  user: "mailer",
  password: "test-password",
  fromEmail: "support@example.test",
  fromName: "ProCare",
};

function createControlledScheduler() {
  const tasks: Array<() => Promise<void>> = [];
  return {
    schedule: (task: () => Promise<void>) => {
      tasks.push(task);
    },
    run: async () => {
      while (tasks.length > 0) {
        const task = tasks.shift();
        if (task) await task();
      }
    },
  };
}

test("known-account reset callback sends an expiring link to the configured frontend", async () => {
  const scheduler = createControlledScheduler();
  let consumedKey = "";
  let deliveredMessage:
    | { to: string; subject: string; text: string; html: string }
    | undefined;

  const handler = createPasswordResetEmailHandler({
    clientUrl: "https://app.procare.example",
    tokenExpiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => smtpConfig,
    consumeRecipientLimit: async (key, rule) => {
      consumedKey = key;
      assert.deepEqual(rule, { max: 3, windowSeconds: 900 });
      return { allowed: true, retryAfterSeconds: 900 };
    },
    scheduleBackgroundTask: scheduler.schedule,
    sendEmail: async (message) => {
      deliveredMessage = message;
    },
  });

  const response = handler({
    user: { email: "Patient@example.test" },
    token: "native-better-auth-token",
  });

  assert.equal(response, undefined);
  assert.equal(deliveredMessage, undefined);
  await scheduler.run();
  assert.equal(consumedKey, "password-reset:recipient:patient@example.test");
  assert.equal(deliveredMessage?.to, "Patient@example.test");
  assert.equal(deliveredMessage?.subject, "Reset your ProCare password");
  assert.match(
    deliveredMessage?.text ?? "",
    /https:\/\/app\.procare\.example\/reset-password\?token=native-better-auth-token/,
  );
  assert.match(deliveredMessage?.text ?? "", /within 60 minutes/);
  assert.match(deliveredMessage?.html ?? "", /href="https:\/\/app\.procare\.example\/reset-password\?token=native-better-auth-token"/);
});

test("recipient throttling suppresses delivery and does not log the address", async () => {
  const scheduler = createControlledScheduler();
  const warnings: string[] = [];
  let delivered = false;
  const recipient = "private@example.test";

  const handler = createPasswordResetEmailHandler({
    clientUrl: "https://app.procare.example",
    tokenExpiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => smtpConfig,
    consumeRecipientLimit: async () => ({
      allowed: false,
      retryAfterSeconds: 120,
    }),
    scheduleBackgroundTask: scheduler.schedule,
    sendEmail: async () => {
      delivered = true;
    },
    warn: (event) => warnings.push(event),
  });

  handler({ user: { email: recipient }, token: "private-token" });
  assert.equal(delivered, false);
  await scheduler.run();

  assert.equal(delivered, false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.includes(recipient), false);
  assert.equal(warnings[0]?.includes("private-token"), false);
});

test("missing or failed SMTP delivery completes safely without leaking reset data", async () => {
  const scheduler = createControlledScheduler();
  const warnings: string[] = [];
  const recipient = "private@example.test";
  const token = "private-reset-token";

  const handler = createPasswordResetEmailHandler({
    clientUrl: "https://app.procare.example",
    tokenExpiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => smtpConfig,
    consumeRecipientLimit: async () => ({
      allowed: true,
      retryAfterSeconds: 900,
    }),
    scheduleBackgroundTask: scheduler.schedule,
    sendEmail: async () => {
      throw new Error(`${recipient} ${token} ${smtpConfig.password}`);
    },
    warn: (event) => warnings.push(event),
  });

  handler({ user: { email: recipient }, token });
  assert.equal(warnings.length, 0);
  await scheduler.run();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.includes(recipient), false);
  assert.equal(warnings[0]?.includes(token), false);
  assert.equal(warnings[0]?.includes(smtpConfig.password), false);

  const missingConfigWarnings: string[] = [];
  const missingConfigScheduler = createControlledScheduler();
  const missingConfigHandler = createPasswordResetEmailHandler({
    clientUrl: "https://app.procare.example",
    tokenExpiresInSeconds: 3600,
    getRecipientRule: () => ({ max: 3, windowSeconds: 900 }),
    getSmtpConfig: () => undefined,
    consumeRecipientLimit: async () => ({
      allowed: true,
      retryAfterSeconds: 900,
    }),
    scheduleBackgroundTask: missingConfigScheduler.schedule,
    sendEmail: async () => {
      assert.fail("SMTP must not be used without configuration.");
    },
    warn: (event) => missingConfigWarnings.push(event),
  });

  missingConfigHandler({ user: { email: recipient }, token });
  await missingConfigScheduler.run();
  assert.equal(missingConfigWarnings.length, 1);
});

test("SMTP transport bounds setup, greeting, and idle socket time while validating TLS", () => {
  assert.deepEqual(createSmtpTransportOptions(smtpConfig), {
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    requireTLS: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    tls: { rejectUnauthorized: true },
    auth: { user: smtpConfig.user, pass: smtpConfig.password },
  });
});

test("background work schedules locally and registers Vercel waitUntil", async () => {
  let localCallback: (() => void) | undefined;
  let localTaskCompleted = false;
  let finishLocalTask = () => {};
  const localTask = new Promise<void>((resolve) => {
    finishLocalTask = resolve;
  });
  const localRuntime: BackgroundTaskRuntime = {
    isVercel: false,
    waitUntil: () => {
      assert.fail("Local Express must not use Vercel waitUntil.");
    },
    deferLocal: (callback) => {
      localCallback = callback;
    },
  };

  scheduleBackgroundTask(
    async () => {
      localTaskCompleted = true;
      finishLocalTask();
    },
    () => assert.fail("Successful local work must not warn."),
    localRuntime,
  );
  assert.equal(localTaskCompleted, false);
  localCallback?.();
  await localTask;
  assert.equal(localTaskCompleted, true);

  let vercelTask: Promise<void> | undefined;
  const vercelRuntime: BackgroundTaskRuntime = {
    isVercel: true,
    waitUntil: (task) => {
      vercelTask = task;
    },
    deferLocal: () => {
      assert.fail("Vercel must register work with waitUntil.");
    },
  };
  let vercelTaskCompleted = false;

  scheduleBackgroundTask(
    async () => {
      vercelTaskCompleted = true;
    },
    () => assert.fail("Successful Vercel work must not warn."),
    vercelRuntime,
  );

  assert.ok(vercelTask);
  assert.equal(vercelTaskCompleted, false);
  await vercelTask;
  assert.equal(vercelTaskCompleted, true);
});

test("background task flush waits for seed mail before database cleanup", async () => {
  let localCallback: (() => void) | undefined;
  let finishWork = () => {};
  const workGate = new Promise<void>((resolve) => {
    finishWork = resolve;
  });
  let workCompleted = false;
  let flushCompleted = false;
  const localRuntime: BackgroundTaskRuntime = {
    isVercel: false,
    waitUntil: () => {
      assert.fail("Local Express must not use Vercel waitUntil.");
    },
    deferLocal: (callback) => {
      localCallback = callback;
    },
  };

  scheduleBackgroundTask(
    async () => {
      await workGate;
      workCompleted = true;
    },
    () => assert.fail("Successful background work must not warn."),
    localRuntime,
  );
  const flush = flushBackgroundTasks().then(() => {
    flushCompleted = true;
  });

  localCallback?.();
  await Promise.resolve();
  assert.equal(workCompleted, false);
  assert.equal(flushCompleted, false);
  finishWork();
  await flush;
  assert.equal(workCompleted, true);
  assert.equal(flushCompleted, true);
});

test("password reset revokes JWT versions using an atomic MongoDB increment", async () => {
  const userId = new ObjectId().toHexString();
  let updatedFilter: { _id: ObjectId } | undefined;
  let updatedDocument: Record<string, unknown> | undefined;
  const collection = {
    updateOne: async (
      filter: { _id: ObjectId },
      update: Record<string, unknown>,
    ) => {
      updatedFilter = filter;
      updatedDocument = update;
      return { matchedCount: 1 };
    },
  };
  const db = { collection: () => collection } as unknown as Db;

  await incrementPasswordResetTokenVersion(db, userId);

  assert.equal(updatedFilter?._id.toHexString(), userId);
  assert.deepEqual(updatedDocument?.$inc, { tokenVersion: 1 });
  assert.ok(updatedDocument?.$set);
});

test("password reset token-version revocation rejects invalid or missing users", async () => {
  const db = {
    collection: () => ({
      updateOne: async () => ({ matchedCount: 0 }),
    }),
  } as unknown as Db;

  await assert.rejects(
    incrementPasswordResetTokenVersion(db, "not-an-object-id"),
    /invalid user ID/i,
  );
  await assert.rejects(
    incrementPasswordResetTokenVersion(db, new ObjectId().toHexString()),
    /user account was not found/i,
  );
});

test("native reset options expire tokens, revoke sessions, and await JWT invalidation", async () => {
  let finishUpdate = () => {};
  const updateComplete = new Promise<void>((resolve) => {
    finishUpdate = resolve;
  });
  let updateStarted = false;
  const db = {
    collection: () => ({
      updateOne: async () => {
        updateStarted = true;
        await updateComplete;
        return { matchedCount: 1 };
      },
    }),
  } as unknown as Db;
  const options = createPasswordResetEmailAndPasswordOptions(db, async () => {});

  assert.equal(options.requireEmailVerification, true);
  assert.equal(options.resetPasswordTokenExpiresIn, 3600);
  assert.equal(options.revokeSessionsOnPasswordReset, true);
  const resetHook = options.onPasswordReset({ user: { id: new ObjectId().toHexString() } });
  assert.equal(updateStarted, true);
  let hookCompleted = false;
  void resetHook.then(() => {
    hookCompleted = true;
  });
  await Promise.resolve();
  assert.equal(hookCompleted, false);
  finishUpdate();
  await resetHook;
  assert.equal(hookCompleted, true);
});
