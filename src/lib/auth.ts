import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";

import { getMongoConnection } from "../config/database.js";
import { getAuthConfig } from "../config/env.js";
import { ObjectId } from "mongodb";

// Suspended বা অনুপস্থিত account-এর জন্য session তৈরি বন্ধ রাখতে status যাচাই করি।
export function isActiveAccountStatus(
  user: object | null | undefined,
): boolean {
  if (!user) return false;
  const accountStatus = "accountStatus" in user ? user.accountStatus : undefined;
  return (accountStatus ?? "active") === "active";
}

// Better Auth instance তৈরি করার function
async function createAuth() {
  const config = getAuthConfig();

  // বিদ্যমান MongoDB connection পুনরায় ব্যবহার
  const { client, db } = await getMongoConnection();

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
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
    },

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
