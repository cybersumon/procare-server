import process from "node:process";

import { config as loadDotenv } from "dotenv";
import { ObjectId, type MongoClient } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import { getAuth } from "../lib/auth.js";
import { flushBackgroundTasks } from "../lib/password-reset.js";

const seedSchema = z.object({
  ADMIN_EMAIL: z.email(),
  ADMIN_PASSWORD: z.string().min(8),
  ADMIN_NAME: z.string().trim().min(1),
});

let seedClient: MongoClient | undefined;

async function seedAdmin(): Promise<string> {
  loadDotenv({ quiet: true });
  const parsed = seedSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error("Admin seed configuration is missing or invalid.");
  }

  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password, ADMIN_NAME: name } = parsed.data;
  const { client, db } = await getMongoConnection();
  seedClient = client;
  const users = db.collection("user");
  const existing = await users.findOne({ email });
  if (existing) {
    if (existing.role === "admin" && existing.accountStatus !== "suspended") {
      return "Admin account already exists.";
    }
    // বিদ্যমান সাধারণ বা suspended account কখনো স্বয়ংক্রিয়ভাবে admin হবে না।
    throw new Error("Admin seed blocked: email belongs to an existing non-active-admin account.");
  }

  const auth = await getAuth();
  const result = await auth.api.signUpEmail({ body: { email, password, name } });
  if (!result.user || !ObjectId.isValid(result.user.id)) {
    throw new Error("Admin seed failed after registration; inspect the account before retrying.");
  }

  const update = await users.updateOne(
    { _id: new ObjectId(result.user.id), email, role: "user" },
    { $set: { role: "admin", accountStatus: "active" } },
  );
  if (update.modifiedCount !== 1) {
    throw new Error("Admin seed failed after registration; inspect the account before retrying.");
  }
  // Seed করা admin-ও verification ছাড়া access পাবে না; connection বন্ধের আগে queued mail শেষ করি।
  await flushBackgroundTasks();
  return "Admin account created.";
}

try {
  const message = await seedAdmin();
  process.stdout.write(`${message}\n`);
} catch {
  process.stderr.write("Admin seed failed. Check configuration and account state securely.\n");
  process.exitCode = 1;
} finally {
  if (seedClient) {
    try {
      await seedClient.close();
    } catch {
      process.stderr.write("Admin seed connection cleanup failed.\n");
      process.exitCode = 1;
    }
  }
}
