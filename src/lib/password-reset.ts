import { waitUntil } from "@vercel/functions";
import process from "node:process";
import { setImmediate } from "node:timers";

import type { RateLimitDecision, RateLimitRule } from "./rate-limits.js";
import type { SmtpConfig } from "../config/env.js";
import {
  createPasswordResetEmailContent,
  createTrustedPasswordResetUrl,
  sendProCareEmail,
  type ProCareEmailTransport,
} from "./email.js";
import { createPasswordResetRecipientKey } from "./rate-limits.js";

export interface PasswordResetRecipient {
  email: string;
}

export interface PasswordResetEmailHandlerDependencies {
  clientUrl: string;
  tokenExpiresInSeconds: number;
  getRecipientRule: () => RateLimitRule;
  getSmtpConfig: () => SmtpConfig | undefined;
  consumeRecipientLimit: (key: string, rule: RateLimitRule) => Promise<RateLimitDecision>;
  sendEmail?: (
    message: { to: string; subject: string; text: string; html: string },
    config: SmtpConfig,
    transport?: ProCareEmailTransport,
  ) => Promise<void>;
  transport?: ProCareEmailTransport;
  scheduleBackgroundTask?: (task: () => Promise<void>) => void;
  warn?: (event: string) => void;
}

export interface PasswordResetBackgroundRuntime {
  isVercel: boolean;
  waitUntil: (task: Promise<void>) => void;
  deferLocal: (callback: () => void) => void;
}

const defaultBackgroundRuntime: PasswordResetBackgroundRuntime = {
  isVercel: process.env.VERCEL === "1",
  waitUntil,
  deferLocal: (callback) => {
    setImmediate(callback);
  },
};

export function schedulePasswordResetTask(
  task: () => Promise<void>,
  warn: (event: string) => void = (event) => console.warn(event),
  runtime: PasswordResetBackgroundRuntime = defaultBackgroundRuntime,
): void {
  const reportFailure = () => warn("Password reset background task failed.");

  if (!runtime.isVercel) {
    runtime.deferLocal(() => {
      void Promise.resolve().then(task).catch(reportFailure);
    });
    return;
  }

  const scheduledTask = Promise.resolve().then(task).catch(reportFailure);
  try {
    runtime.waitUntil(scheduledTask);
  } catch {
    warn("Password reset background scheduling failed.");
    runtime.deferLocal(() => {
      void scheduledTask;
    });
  }
}

export function createPasswordResetEmailHandler(
  dependencies: PasswordResetEmailHandlerDependencies,
): (input: { user: PasswordResetRecipient; token: string }) => void {
  const warn = dependencies.warn ?? ((event: string) => console.warn(event));
  const sendEmail = dependencies.sendEmail ?? sendProCareEmail;
  const schedule =
    dependencies.scheduleBackgroundTask ??
    ((task: () => Promise<void>) => schedulePasswordResetTask(task, warn));

  const deliver = async ({ user, token }: { user: PasswordResetRecipient; token: string }) => {
    let recipientLimit: RateLimitDecision;
    try {
      recipientLimit = await dependencies.consumeRecipientLimit(
        createPasswordResetRecipientKey(user.email),
        dependencies.getRecipientRule(),
      );
    } catch {
      warn("Password reset recipient throttle unavailable.");
      return;
    }

    if (!recipientLimit.allowed) {
      warn("Password reset email suppressed by recipient rate limit.");
      return;
    }

    let smtpConfig: SmtpConfig | undefined;
    try {
      smtpConfig = dependencies.getSmtpConfig();
    } catch {
      warn("Password reset SMTP configuration is invalid.");
      return;
    }

    if (!smtpConfig) {
      warn("Password reset SMTP service is not configured.");
      return;
    }

    try {
      const resetUrl = createTrustedPasswordResetUrl(token, dependencies.clientUrl);
      const content = createPasswordResetEmailContent(
        resetUrl,
        dependencies.tokenExpiresInSeconds,
      );
      await sendEmail(
        { to: user.email, ...content },
        smtpConfig,
        dependencies.transport,
      );
    } catch {
      warn("Password reset email delivery failed.");
    }
  };

  return (input) => {
    schedule(() => deliver(input));
  };
}
