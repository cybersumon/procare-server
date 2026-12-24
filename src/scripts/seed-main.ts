import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { hashPassword } from "better-auth/crypto";
import { ObjectId, type MongoClient } from "mongodb";

import { createMongoClient } from "../config/database.js";
import { getMainSeedConfig } from "../config/env.js";
import {
  MAIN_OPERATOR_NAMES,
  MAIN_PATIENT_NAMES,
  MAIN_SEED_CONFIRMATION,
  parseDemoSeedMode,
  seedDemoDatabase,
  type DemoAuthAdapter,
} from "../lib/demo-seeder.js";

type SeedStage =
  | "environment"
  | "client setup"
  | "connection"
  | "database access"
  | "seeder execution"
  | "cleanup";

const safeErrorNames = new Set([
  "Error",
  "TypeError",
  "MongoParseError",
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerError",
  "MongoServerSelectionError",
  "MongoOperationTimeoutError",
]);

const safeCodes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EACCES",
  "AuthenticationFailed",
]);

/** Safe diagnostic — শুধু allowlisted error class ও code; raw message/stack কখনো নয়। */
function findSafeCode(value: unknown, seen = new Set<object>(), depth = 0): string | undefined {
  if (typeof value !== "object" || value === null || seen.has(value) || depth > 5) {
    return undefined;
  }
  seen.add(value);
  const details = value as Record<string, unknown>;
  if (details.code === 18) return "18";
  if (typeof details.code === "string" && safeCodes.has(details.code)) return details.code;
  if (details.codeName === "AuthenticationFailed") return "AuthenticationFailed";
  for (const nested of [details.cause, details.reason, details.error]) {
    const code = findSafeCode(nested, seen, depth + 1);
    if (code) return code;
  }
  if (details.servers instanceof Map) {
    for (const server of details.servers.values()) {
      const code = findSafeCode(server, seen, depth + 1);
      if (code) return code;
    }
  }
  return undefined;
}

function describeFailure(stage: SeedStage, error: unknown): string {
  const code = findSafeCode(error) ?? "unavailable";
  const errorName =
    error instanceof Error && safeErrorNames.has(error.name) ? error.name : "OtherError";
  return `Main seeder failed. Stage: ${stage}; error class: ${errorName}; safe code: ${code}.`;
}

async function main(): Promise<void> {
  let stage: SeedStage = "environment";
  let client: MongoClient | undefined;

  try {
    const mode = parseDemoSeedMode(process.argv.slice(2));
    const config = getMainSeedConfig();
    // Main DB-র জন্য আলাদা confirmation value; demo seeder-এর guard অপরিবর্তিত।
    if (mode === "apply" && config.confirmation !== MAIN_SEED_CONFIRMATION) {
      throw new Error("Main seed write requires the explicit confirmation environment value.");
    }
    if (
      mode === "apply" &&
      (!config.operatorPassword || !config.patientPassword || !config.doctorPassword)
    ) {
      throw new Error(
        "Main seed apply requires MAIN_SEED_OPERATOR_PASSWORD, MAIN_SEED_PATIENT_PASSWORD and MAIN_SEED_DOCTOR_PASSWORD.",
      );
    }

    stage = "client setup";
    client = createMongoClient(config.mongodbUri);

    stage = "connection";
    await client.connect();

    stage = "database access";
    const db = client.db(config.databaseName);
    await db.command({ ping: 1 });

    // Existing admin account preserve করি — নতুন admin তৈরি করি না।
    const existingAdmin = await db
      .collection("user")
      .findOne({ email: config.adminEmail, role: "admin" });
    const existingAdminId =
      existingAdmin && existingAdmin._id instanceof ObjectId ? existingAdmin._id : undefined;

    let authAdapter: DemoAuthAdapter | undefined;
    if (mode === "apply") {
      const auth = betterAuth({
        database: mongodbAdapter(db, { client }),
        baseURL: config.betterAuthUrl,
        secret: config.betterAuthSecret,
        emailAndPassword: { enabled: true },
        user: {
          additionalFields: {
            role: { type: "string", required: false, input: false },
            accountStatus: { type: "string", required: false, input: false },
            tokenVersion: { type: "number", required: false, input: false },
            demoSeedKey: { type: "string", required: false, input: false },
          },
        },
      });
      const context = await auth.$context;
      authAdapter = {
        hashPassword,
        createUser: (user) =>
          context.internalAdapter.createUser(user, { method: "email-password" }),
        findCredentialAccount: (userId) =>
          context.internalAdapter.findCredentialAccount(userId),
        linkCredentialAccount: (account) => context.internalAdapter.linkAccount(account),
      };
    }

    stage = "seeder execution";
    const summary = await seedDemoDatabase({
      db,
      auth: authAdapter,
      mode,
      adminEmail: config.adminEmail,
      passwords: {
        admin: config.adminPassword,
        operator: config.operatorPassword ?? "",
        patient: config.patientPassword ?? "",
        doctor: config.doctorPassword ?? "",
      },
      includeAdmin: false,
      operatorNames: MAIN_OPERATOR_NAMES,
      patientNames: MAIN_PATIENT_NAMES,
      existingAdminId,
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    console.error(describeFailure(stage, error));
    process.exitCode = 1;
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (error) {
        console.error(describeFailure("cleanup", error));
        process.exitCode = 1;
      }
    }
  }
}

await main();
