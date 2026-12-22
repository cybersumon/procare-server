import nodemailer, { type Transporter } from "nodemailer";

import type { SmtpConfig } from "../config/env.js";

export interface ProCareEmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface ProCareEmailTransport {
  sendMail(message: {
    from: { name: string; address: string };
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
}

export interface PasswordResetEmailContent {
  subject: string;
  text: string;
  html: string;
}

export interface EmailVerificationContent {
  subject: string;
  text: string;
  html: string;
}

let cachedTransport:
  | { config: SmtpConfig; transport: Transporter }
  | undefined;

const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
const SMTP_GREETING_TIMEOUT_MS = 10_000;
const SMTP_SOCKET_TIMEOUT_MS = 20_000;

function hasSameTransportConfig(left: SmtpConfig, right: SmtpConfig): boolean {
  return (
    left.host === right.host &&
    left.port === right.port &&
    left.secure === right.secure &&
    left.user === right.user &&
    left.password === right.password &&
    left.fromEmail === right.fromEmail &&
    left.fromName === right.fromName
  );
}

export function createSmtpTransportOptions(config: SmtpConfig) {
  return {
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    tls: { rejectUnauthorized: true },
    ...(config.user && config.password
      ? { auth: { user: config.user, pass: config.password } }
      : {}),
  };
}

function getTransport(config: SmtpConfig): Transporter {
  if (cachedTransport && hasSameTransportConfig(cachedTransport.config, config)) {
    return cachedTransport.transport;
  }

  const transport = nodemailer.createTransport(createSmtpTransportOptions(config));
  cachedTransport = { config, transport };
  return transport;
}

export function createTrustedPasswordResetUrl(token: string, clientUrl: string): string {
  if (!token || token.length > 512) {
    throw new Error("Password reset token is invalid.");
  }

  const trustedFrontend = new URL(clientUrl);
  if (trustedFrontend.protocol !== "https:" && trustedFrontend.protocol !== "http:") {
    throw new Error("Password reset frontend URL must use HTTP or HTTPS.");
  }

  const resetUrl = new URL("/reset-password", trustedFrontend.origin);
  resetUrl.searchParams.set("token", token);
  return resetUrl.toString();
}

export function createTrustedEmailVerificationUrl(
  url: string,
  authUrl: string,
  clientUrl: string,
): string {
  const verificationUrl = new URL(url);
  const trustedAuthOrigin = new URL(authUrl);
  const trustedClient = new URL(clientUrl);
  const token = verificationUrl.searchParams.get("token");

  if (
    !token ||
    token.length > 512 ||
    (trustedAuthOrigin.protocol !== "https:" && trustedAuthOrigin.protocol !== "http:") ||
    (trustedClient.protocol !== "https:" && trustedClient.protocol !== "http:") ||
    verificationUrl.origin !== trustedAuthOrigin.origin
  ) {
    throw new Error("Email verification URL is not trusted.");
  }

  const callbackValue = verificationUrl.searchParams.get("callbackURL");
  if (callbackValue) {
    const callbackUrl = new URL(callbackValue, trustedClient.origin);
    if (
      callbackUrl.origin !== trustedClient.origin ||
      callbackUrl.username ||
      callbackUrl.password
    ) {
      throw new Error("Email verification callback URL is not trusted.");
    }
    verificationUrl.searchParams.set("callbackURL", callbackUrl.toString());
  } else {
    verificationUrl.searchParams.set("callbackURL", trustedClient.origin);
  }

  return verificationUrl.toString();
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function createPasswordResetEmailContent(
  resetUrl: string,
  expiresInSeconds: number,
): PasswordResetEmailContent {
  const safeResetUrl = escapeHtml(resetUrl);
  const expirationMinutes = Math.ceil(expiresInSeconds / 60);
  return {
    subject: "Reset your ProCare password",
    text: [
      "We received a request to reset the password for your ProCare account.",
      `Use this secure link within ${expirationMinutes} minutes:`,
      resetUrl,
      "If you did not request a reset, you can ignore this email.",
    ].join("\n\n"),
    html: [
      "<!doctype html>",
      '<html lang="en"><body style="margin:0;background:#f4f7f8;font-family:Arial,sans-serif;color:#142b3b">',
      '<main style="max-width:560px;margin:32px auto;padding:32px;background:#fff;border-radius:12px">',
      '<p style="color:#087f8c;font-weight:700;letter-spacing:.08em">PROCARE</p>',
      "<h1 style=\"font-size:24px\">Reset your password</h1>",
      "<p>We received a request to reset the password for your ProCare account.</p>",
      `<p>This secure link expires in ${expirationMinutes} minutes.</p>`,
      `<p><a href="${safeResetUrl}" style="display:inline-block;padding:12px 20px;background:#087f8c;color:#fff;text-decoration:none;border-radius:6px">Reset password</a></p>`,
      "<p>If you did not request a reset, you can ignore this email.</p>",
      '<p style="margin-top:32px;color:#526674;font-size:13px">ProCare Support</p>',
      "</main></body></html>",
    ].join(""),
  };
}

export function createEmailVerificationContent(
  verificationUrl: string,
  expiresInSeconds: number,
): EmailVerificationContent {
  const safeVerificationUrl = escapeHtml(verificationUrl);
  const expirationMinutes = Math.ceil(expiresInSeconds / 60);
  return {
    subject: "Verify your ProCare email address",
    text: [
      "Confirm your email address to activate your ProCare account.",
      `This secure link expires in ${expirationMinutes} minutes:`,
      verificationUrl,
      "If you did not create this account, you can ignore this email.",
    ].join("\n\n"),
    html: [
      "<!doctype html>",
      '<html lang="en"><body style="margin:0;background:#f4f7f8;font-family:Arial,sans-serif;color:#142b3b">',
      '<main style="max-width:560px;margin:32px auto;padding:32px;background:#fff;border-radius:12px">',
      '<p style="color:#087f8c;font-weight:700;letter-spacing:.08em">PROCARE</p>',
      "<h1 style=\"font-size:24px\">Verify your email address</h1>",
      "<p>Confirm your email address to activate your ProCare account.</p>",
      `<p>This secure link expires in ${expirationMinutes} minutes.</p>`,
      `<p><a href="${safeVerificationUrl}" style="display:inline-block;padding:12px 20px;background:#087f8c;color:#fff;text-decoration:none;border-radius:6px">Verify email</a></p>`,
      "<p>If you did not create this account, you can ignore this email.</p>",
      '<p style="margin-top:32px;color:#526674;font-size:13px">ProCare Support</p>',
      "</main></body></html>",
    ].join(""),
  };
}

export async function sendProCareEmail(
  message: ProCareEmailMessage,
  config: SmtpConfig,
  transport: ProCareEmailTransport = getTransport(config),
): Promise<void> {
  await transport.sendMail({
    from: { name: config.fromName, address: config.fromEmail },
    ...message,
  });
}
