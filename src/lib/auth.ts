import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";

import { getMongoConnection } from "../config/database.js";
import { getAuthConfig } from "../config/env.js";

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

    // User role configuration
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "user",

          // Registration থেকে role পরিবর্তন করা যাবে না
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