import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";
import { ObjectId, type Db } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getAuthConfig, getSmtpConfig } from "../config/env.js";
import {
  consumeRateLimit,
  getConfiguredRateLimitConfig,
} from "./rate-limits.js";
import { createPasswordResetEmailHandler } from "./password-reset.js";

// Suspended বা অনুপস্থিত account-এর জন্য session তৈরি বন্ধ রাখতে status যাচাই করি।
export function isActiveAccountStatus(
  user: object | null | undefined,
): boolean {
  if (!user) return false;
  const accountStatus = "accountStatus" in user ? user.accountStatus : undefined;
  return (accountStatus ?? "active") === "active";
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
    resetPasswordTokenExpiresIn: 3600,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword,
    onPasswordReset: async ({ user }: { user: { id: string } }) =>
      incrementPasswordResetTokenVersion(db, user.id),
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
      session: {
        create: {
          before: async (session, ctx) => {
            if (!ObjectId.isValid(session.userId)) return false;
            // Transaction-এর ভেতরে uncommitted user খুঁজতে Better Auth-এর internalAdapter ব্যবহার করি।
            const user = ctx?.context?.internalAdapter
              ? await ctx.context.internalAdapter.findUserById(session.userId)
              : await db.collection("user").findOne(
                  { _id: new ObjectId(session.userId) },
                  { projection: { accountStatus: 1 } },
                );
            // Suspended অথবা অনুপস্থিত account নতুন session তৈরি করতে পারবে না।
            return isActiveAccountStatus(user);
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
