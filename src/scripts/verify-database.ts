import process from "node:process";
import type { MongoClient } from "mongodb";

import { createMongoClient } from "../config/database.js";
import { getDatabaseConfig } from "../config/env.js";

type Stage = "environment" | "client setup" | "connection" | "ping" | "cleanup";

interface Diagnostic {
  stage: Stage;
  errorName: string;
  code: string;
  area: string;
}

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

function findSafeCode(value: unknown, seen = new Set<object>(), depth = 0): string | undefined {
  if (typeof value !== "object" || value === null || seen.has(value) || depth > 5) {
    return undefined;
  }

  seen.add(value);
  const details = value as Record<string, unknown>;
  if (details.code === 18) {
    return "18";
  }
  if (typeof details.code === "string" && safeCodes.has(details.code)) {
    return details.code;
  }
  if (details.codeName === "AuthenticationFailed") {
    return "AuthenticationFailed";
  }

  // Topology-র server নাম না দেখিয়ে শুধু ভেতরের পরিচিত error code খুঁজি।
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

function makeDiagnostic(stage: Stage, error: unknown): Diagnostic {
  const code = findSafeCode(error) ?? "unavailable";
  const errorName = error instanceof Error && safeErrorNames.has(error.name) ? error.name : "OtherError";
  const area =
    code === "ENOTFOUND" || code === "EAI_AGAIN"
      ? "DNS"
      : code === "18" || code === "AuthenticationFailed"
        ? "authentication"
        : stage;

  return { stage, errorName, code, area };
}

async function verifyDatabase(): Promise<Diagnostic | undefined> {
  let client: MongoClient | undefined;
  let stage: Stage = "environment";
  let failure: Diagnostic | undefined;

  try {
    const { uri, databaseName } = getDatabaseConfig();
    stage = "client setup";
    client = createMongoClient(uri);
    stage = "connection";
    await client.connect();
    stage = "ping";
    await client.db(databaseName).command({ ping: 1 });
  } catch (error) {
    failure = makeDiagnostic(stage, error);
  } finally {
    if (client) {
      try {
        // Cleanup ব্যর্থ হলেও মূল connection বা ping failure-এর তথ্য অক্ষত রাখি।
        await client.close();
      } catch (error) {
        failure ??= makeDiagnostic("cleanup", error);
      }
    }
  }

  return failure;
}

const failure = await verifyDatabase();
if (failure) {
  process.stderr.write(
    `MongoDB verification failed. Stage: ${failure.stage}; error class: ${failure.errorName}; safe code: ${failure.code}; area: ${failure.area}.\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write("MongoDB ping succeeded.\n");
}
