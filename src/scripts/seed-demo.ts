import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { hashPassword } from "better-auth/crypto";
import { MongoClient } from "mongodb";

import { getDemoSeedConfig } from "../config/env.js";
import {
  assertDemoSeedWriteConfirmed,
  parseDemoSeedMode,
  seedDemoDatabase,
  type DemoAuthAdapter,
} from "../lib/demo-seeder.js";

async function main(): Promise<void> {
  const mode = parseDemoSeedMode(process.argv.slice(2));
  const config = getDemoSeedConfig();
  assertDemoSeedWriteConfirmed(mode, config.confirmation);

  const client = new MongoClient(config.mongodbUri, {
    serverSelectionTimeoutMS: 10_000,
  });

  try {
    await client.connect();
    const db = client.db(config.databaseName);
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
        linkCredentialAccount: (account) =>
          context.internalAdapter.linkAccount(account),
      };
    }

    const summary = await seedDemoDatabase({
      db,
      auth: authAdapter,
      mode,
      adminEmail: config.adminEmail,
      passwords: {
        admin: config.adminPassword,
        operator: config.operatorPassword,
        patient: config.patientPassword,
        doctor: config.doctorPassword,
      },
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  console.error(`Demo seeder failed (${errorType}); sensitive details were not logged.`);
  process.exitCode = 1;
});
