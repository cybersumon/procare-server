import { config as loadDotenv } from "dotenv";
import type { Db, MongoClient } from "mongodb";

import { createMongoClient } from "../../src/config/database.js";
import { getDatabaseConfig } from "../../src/config/env.js";

/**
 * Integration test-এর জন্য সম্পূর্ণ আলাদা, অস্থায়ী test database।
 * কখনোই configured `MONGODB_DB_NAME` (procare_db) ব্যবহার করে না —
 * নাম মিলে গেলে explicit error দিয়ে থেমে যায়।
 */
export interface TestDatabaseHandle {
  client: MongoClient;
  db: Db;
  databaseName: string;
  cleanup: () => Promise<void>;
}

export function isTestDatabaseAvailable(): boolean {
  loadDotenv({ quiet: true });
  return Boolean(process.env.MONGODB_URI && process.env.MONGODB_DB_NAME);
}

export async function openIsolatedTestDatabase(): Promise<TestDatabaseHandle> {
  // getDatabaseConfig() একই DNS resolver setup প্রয়োগ করে — SRV lookup কাজ করে।
  const { uri, databaseName: configuredName } = getDatabaseConfig();

  const databaseName = `${configuredName}_test_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
  if (databaseName === configuredName) {
    throw new Error("Refusing to run integration tests against the configured application database.");
  }

  const client = createMongoClient(uri);
  await client.connect();
  const db = client.db(databaseName);

  return {
    client,
    db,
    databaseName,
    cleanup: async () => {
      try {
        await db.dropDatabase();
      } finally {
        await client.close();
      }
    },
  };
}
