import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";

import { getMongoConnection } from "../config/database.js";
import { getAuthConfig } from "../config/env.js";
import { ObjectId } from "mongodb";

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

    // MongoDB Adapter
    database: mongodbAdapter(db, {
      client,
    }),

    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            if (!ObjectId.isValid(session.userId)) return false;
            const user = await db.collection("user").findOne(
              { _id: new ObjectId(session.userId) },
              { projection: { accountStatus: 1 } },
            );
            // Suspended account নতুন session তৈরি করতে পারবে না।
            return Boolean(user && (user.accountStatus ?? "active") === "active");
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
  },
},

    // Better Auth JWT Plugin
    plugins: [
      jwt({
        jwt: {
          issuer: config.BETTER_AUTH_URL,
          audience: "procare-api",
          expirationTime: "15m",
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
