import {
  betterAuth,
  type Account,
  type GenericEndpointContext,
} from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
} from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { ObjectId, type Db } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  getAuthConfig,
  getSmtpConfig,
  type SmtpConfig,
} from "../config/env.js";
import {
  createEmailVerificationContent,
  createTrustedEmailVerificationUrl,
  sendProCareEmail,
  type ProCareEmailMessage,
} from "./email.js";
import {
  consumeRateLimit,
  createEmailVerificationRecipientKey,
  getConfiguredRateLimitConfig,
  type RateLimitDecision,
  type RateLimitRule,
} from "./rate-limits.js";
import {
  createPasswordResetEmailHandler,
  scheduleBackgroundTask,
} from "./password-reset.js";

// Suspended বা অনুপস্থিত account-এর জন্য session তৈরি বন্ধ রাখতে status যাচাই করি।
export function isActiveAccountStatus(
  user: object | null | undefined,
): boolean {
  if (!user) return false;
  const accountStatus = "accountStatus" in user ? user.accountStatus : undefined;
  return (accountStatus ?? "active") === "active";
}

export function isEmailVerified(user: object | null | undefined): boolean {
  return Boolean(user && "emailVerified" in user && user.emailVerified === true);
}

export function canCreateAuthenticatedSession(user: object | null | undefined): boolean {
  return isActiveAccountStatus(user) && isEmailVerified(user);
}

export interface EmailVerificationEmailHandlerDependencies {
  authUrl: string;
  clientUrl: string;
  expiresInSeconds: number;
  getRecipientRule: () => RateLimitRule;
  getSmtpConfig: () => SmtpConfig | undefined;
  consumeRecipientLimit: (key: string, rule: RateLimitRule) => Promise<RateLimitDecision>;
  sendEmail?: (message: ProCareEmailMessage, config: SmtpConfig) => Promise<void>;
  scheduleBackgroundTask?: (task: () => Promise<void>) => void;
  warn?: (event: string) => void;
}

export function createEmailVerificationEmailHandler(
  dependencies: EmailVerificationEmailHandlerDependencies,
): (input: {
  user: { email: string; emailVerified?: boolean };
  url: string;
  token: string;
}) => Promise<void> {
  const warn = dependencies.warn ?? ((event: string) => console.warn(event));
  const sendEmail = dependencies.sendEmail ?? sendProCareEmail;
  const schedule =
    dependencies.scheduleBackgroundTask ??
    ((task: () => Promise<void>) => scheduleBackgroundTask(task, warn));

  const deliver = async (input: { user: { email: string }; url: string }) => {
    let recipientLimit: RateLimitDecision;
    try {
      recipientLimit = await dependencies.consumeRecipientLimit(
        createEmailVerificationRecipientKey(input.user.email),
        dependencies.getRecipientRule(),
      );
    } catch {
      warn("Email verification recipient throttle unavailable.");
      return;
    }

    if (!recipientLimit.allowed) {
      warn("Email verification email suppressed by recipient rate limit.");
      return;
    }

    let smtpConfig: SmtpConfig | undefined;
    try {
      smtpConfig = dependencies.getSmtpConfig();
    } catch {
      warn("Email verification SMTP configuration is invalid.");
      return;
    }

    if (!smtpConfig) {
      warn("Email verification SMTP service is not configured.");
      return;
    }

    try {
      const verificationUrl = createTrustedEmailVerificationUrl(
        input.url,
        dependencies.authUrl,
        dependencies.clientUrl,
      );
      const content = createEmailVerificationContent(
        verificationUrl,
        dependencies.expiresInSeconds,
      );
      await sendEmail({ to: input.user.email, ...content }, smtpConfig);
    } catch {
      warn("Email verification email delivery failed.");
    }
  };

  return async ({ user, url }) => {
    if (user.emailVerified === true) return;
    schedule(() => deliver({ user: { email: user.email }, url }));
  };
}

export function createEmailVerificationOptions(
  sendVerificationEmail: (input: {
    user: { email: string; emailVerified?: boolean };
    url: string;
    token: string;
  }) => Promise<void>,
) {
  return {
    sendOnSignUp: true,
    expiresIn: 3600,
    sendVerificationEmail,
  };
}

export async function incrementPasswordResetTokenVersion(
  db: Db,
  userId: string,
): Promise<void> {
  if (!ObjectId.isValid(userId)) {
    throw new Error("Password reset returned an invalid user ID.");
  }

  const result = await db.collection("user").updateOne(
    { _id: new ObjectId(userId) },
    { $inc: { tokenVersion: 1 }, $set: { updatedAt: new Date() } },
  );
  if (result.matchedCount !== 1) {
    throw new Error("Password reset user account was not found for token revocation.");
  }
}

export function createPasswordResetEmailAndPasswordOptions(
  db: Db,
  sendResetPassword: (input: { user: { email: string }; token: string }) => Promise<void>,
) {
  // Better Auth native flow token expiry/single-use ও session revoke সামলায়; JWT invalidation এই hook-এ await করি।
  return {
    enabled: true,
    minPasswordLength: 8,
    requireEmailVerification: true,
    resetPasswordTokenExpiresIn: 3600,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword,
    onPasswordReset: async ({ user }: { user: { id: string } }) =>
      incrementPasswordResetTokenVersion(db, user.id),
  };
}

interface PasswordChangeUserAdapter {
  getTokenVersion(userId: string): Promise<unknown>;
  setTokenVersion(userId: string, tokenVersion: number): Promise<boolean>;
}

export async function incrementPasswordChangeTokenVersion(
  accountUpdate: { password?: unknown },
  path: string | undefined,
  userId: string | undefined,
  adapter: PasswordChangeUserAdapter | undefined,
): Promise<void> {
  if (path !== "/change-password" || typeof accountUpdate.password !== "string") {
    return;
  }
  if (!userId || !adapter) {
    throw new Error("Password change account update has no authenticated user adapter.");
  }

  const storedVersion = await adapter.getTokenVersion(userId);
  const currentVersion = storedVersion === undefined ? 0 : storedVersion;
  if (
    typeof currentVersion !== "number" ||
    !Number.isSafeInteger(currentVersion) ||
    currentVersion < 0
  ) {
    throw new Error("Password change token version is invalid.");
  }
  const nextVersion = currentVersion + 1;
  if (!Number.isSafeInteger(nextVersion)) {
    throw new Error("Password change token version exceeds the safe integer range.");
  }

  if (!(await adapter.setTokenVersion(userId, nextVersion))) {
    throw new Error("Password change token version could not be updated.");
  }
}

export function createPasswordChangeAccountUpdateHook() {
  return async (
    accountUpdate: Partial<Account> & Record<string, unknown>,
    context: GenericEndpointContext | null,
  ): Promise<void> => {
    const internalAdapter = context?.context.internalAdapter;
    const adapter: PasswordChangeUserAdapter | undefined = internalAdapter
      ? {
          getTokenVersion: async (userId) => {
            const user = await internalAdapter.findUserById(userId);
            return user && "tokenVersion" in user ? user.tokenVersion : undefined;
          },
          setTokenVersion: async (userId, tokenVersion) => {
            const user = await internalAdapter.updateUser(userId, { tokenVersion });
            return Boolean(user);
          },
        }
      : undefined;

    await incrementPasswordChangeTokenVersion(
      accountUpdate,
      context?.path,
      context?.context.session?.user?.id,
      adapter,
    );
  };
}

export function forceOtherSessionRevocation(
  body: Record<string, unknown>,
): Record<string, unknown> & { revokeOtherSessions: true } {
  return { ...body, revokeOtherSessions: true };
}

export function createPasswordChangeSecurityPlugin(db: Db) {
  return {
    id: "procare-password-change-security",
    hooks: {
      before: [
        {
          matcher: (context: { path?: string }) =>
            context.path === "/change-password",
          handler: createAuthMiddleware(async (context) => {
            const session = await getAuthoritativeSessionFromCtx(context);
            if (!session?.session) return;

            const userId = session.user.id;
            if (!ObjectId.isValid(userId)) {
              throw APIError.fromStatus("UNAUTHORIZED", {
                message: "Authenticated account could not be verified.",
              });
            }

            const user = await db.collection("user").findOne(
              { _id: new ObjectId(userId) },
              { projection: { accountStatus: 1, emailVerified: 1 } },
            );
            if (!canCreateAuthenticatedSession(user)) {
              throw APIError.fromStatus("FORBIDDEN", {
                message: "An active verified account is required.",
              });
            }

            if (
              context.body &&
              typeof context.body === "object" &&
              !Array.isArray(context.body)
            ) {
              context.body = forceOtherSessionRevocation(
                context.body as Record<string, unknown>,
              );
            }
          }),
        },
      ],
    },
  };
}

// Better Auth instance তৈরি করার function
async function createAuth() {
  const config = getAuthConfig();

  // বিদ্যমান MongoDB connection পুনরায় ব্যবহার
  const { client, db } = await getMongoConnection();
  const sendPasswordResetEmail = createPasswordResetEmailHandler({
    clientUrl: config.CLIENT_URL,
    tokenExpiresInSeconds: 3600,
    getRecipientRule: () => getConfiguredRateLimitConfig().passwordResetRecipient,
    getSmtpConfig,
    consumeRecipientLimit: (key, rule) => consumeRateLimit(db, key, rule),
  });
  const sendVerificationEmail = createEmailVerificationEmailHandler({
    authUrl: config.BETTER_AUTH_URL,
    clientUrl: config.CLIENT_URL,
    expiresInSeconds: 3600,
    getRecipientRule: () => getConfiguredRateLimitConfig().verificationResend,
    getSmtpConfig,
    consumeRecipientLimit: (key, rule) => consumeRateLimit(db, key, rule),
  });

  return betterAuth({
    appName: "ProCare",

    secret: config.BETTER_AUTH_SECRET,

    baseURL: config.BETTER_AUTH_URL,

    basePath: "/api/auth",

    // duplicate limiter এড়িয়ে Express-এর shared Mongo limiter ব্যবহার করি।
    rateLimit: {
      enabled: false,
    },

    // MongoDB Adapter
    database: mongodbAdapter(db, {
      client,
    }),

    databaseHooks: {
      account: {
        update: {
          before: createPasswordChangeAccountUpdateHook(),
        },
      },
      session: {
        create: {
          before: async (session, ctx) => {
            if (!ObjectId.isValid(session.userId)) return false;
            // Transaction-এর ভেতরে uncommitted user খুঁজতে Better Auth-এর internalAdapter ব্যবহার করি।
            const user = ctx?.context?.internalAdapter
              ? await ctx.context.internalAdapter.findUserById(session.userId)
              : await db.collection("user").findOne(
                  { _id: new ObjectId(session.userId) },
                  { projection: { accountStatus: 1, emailVerified: 1 } },
                );
            // Suspended এবং unverified account কোনো auth flow থেকেই session পাবে না।
            return canCreateAuthenticatedSession(user);
          },
        },
      },
    },

    // Email এবং Password Authentication
    emailAndPassword: createPasswordResetEmailAndPasswordOptions(
      db,
      async ({ user, token }) => {
        sendPasswordResetEmail({ user: { email: user.email }, token });
      },
    ),

    emailVerification: createEmailVerificationOptions(sendVerificationEmail),

    // অনুমোদিত Frontend URL
    trustedOrigins: [config.CLIENT_URL],

    // Google credentials থাকলে OAuth চালু হবে
    socialProviders:
      config.GOOGLE_CLIENT_ID &&
      config.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: config.GOOGLE_CLIENT_ID,
              clientSecret: config.GOOGLE_CLIENT_SECRET,
              requireEmailVerification: true,
            },
          }
        : {},

    user: {
  additionalFields: {
    role: {
      type: "string",
      required: false,
      defaultValue: "user",
      input: false,
    },

    // Account সক্রিয় নাকি suspended তা নির্ধারণ করবে
    accountStatus: {
      type: "string",
      required: false,
      defaultValue: "active",
      input: false,
    },

    // Suspend হলে এই version বেড়ে পুরোনো JWT স্থায়ীভাবে বাতিল করে
    tokenVersion: {
      type: "number",
      required: false,
      defaultValue: 0,
      input: false,
    },
  },
},

    // Better Auth JWT Plugin
    plugins: [
      jwt({
        jwt: {
          issuer: config.BETTER_AUTH_URL,
          audience: "procare-api",
          expirationTime: "15m",
          definePayload: ({ user }) => ({
            ...user,
            tokenVersion: typeof user.tokenVersion === "number" ? user.tokenVersion : 0,
          }),
        },
      }),
      createPasswordChangeSecurityPlugin(db),
    ],
  });
}

// Authentication instance পুনরায় ব্যবহার করা
let authPromise:
  | ReturnType<typeof createAuth>
  | undefined;

export function getAuth() {
  authPromise ??= createAuth().catch((error: unknown) => {
    authPromise = undefined;
    throw error;
  });

  return authPromise;
}
