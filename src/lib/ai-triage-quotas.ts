import { createHash } from "node:crypto";
import type { Db, Document, MongoClient } from "mongodb";

export const AI_TRIAGE_QUOTA_COLLECTION = "ai_triage_quotas";
const QUOTA_RETENTION_DAYS = 90;
const MAX_COUNTER_INITIALIZATION_RETRIES = 3;

export interface AiTriageQuotaLimits {
  patientDailyLimit: number;
  globalDailyLimit: number;
}

interface AiTriageQuotaDocument extends Document {
  _id: string;
  count: number;
  day: string;
  scope: "global" | "patient";
  expiresAt: Date;
  updatedAt?: Date;
}

class QuotaLimitReachedError extends Error {}

const indexPromises = new WeakMap<Db, Promise<void>>();

async function ensureAiTriageQuotaIndexes(db: Db): Promise<void> {
  let indexPromise = indexPromises.get(db);
  if (!indexPromise) {
    indexPromise = db
      .collection(AI_TRIAGE_QUOTA_COLLECTION)
      .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      .then(() => undefined)
      .catch((error: unknown) => {
        indexPromises.delete(db);
        throw error;
      });
    indexPromises.set(db, indexPromise);
  }
  await indexPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

async function incrementCounter(
  db: Db,
  counterId: string,
  scope: "global" | "patient",
  day: string,
  limit: number,
  expiresAt: Date,
  now: Date,
  session: Awaited<ReturnType<MongoClient["startSession"]>>,
): Promise<boolean> {
  const counters = db.collection<AiTriageQuotaDocument>(AI_TRIAGE_QUOTA_COLLECTION);
  await counters.updateOne(
    { _id: counterId },
    {
      $setOnInsert: {
        count: 0,
        day,
        scope,
        expiresAt,
      },
    },
    { upsert: true, session },
  );

  const result = await counters.updateOne(
    { _id: counterId, count: { $lt: limit } },
    { $inc: { count: 1 }, $set: { updatedAt: now } },
    { session },
  );
  return result.modifiedCount === 1;
}

export async function reserveAiTriageQuota(
  client: MongoClient,
  db: Db,
  patientId: string,
  limits: AiTriageQuotaLimits,
  now = new Date(),
): Promise<boolean> {
  if (!patientId.trim()) throw new Error("Authenticated patient ID is required.");
  await ensureAiTriageQuotaIndexes(db);

  const day = now.toISOString().slice(0, 10);
  const patientHash = createHash("sha256").update(patientId).digest("hex");
  const expiresAt = new Date(
    Date.parse(`${day}T00:00:00.000Z`) +
      QUOTA_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const globalCounterId = `ai-triage:global:${day}`;
  const patientCounterId = `ai-triage:patient:${patientHash}:${day}`;

  for (let attempt = 0; attempt < MAX_COUNTER_INITIALIZATION_RETRIES; attempt += 1) {
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const globalAllowed = await incrementCounter(
          db,
          globalCounterId,
          "global",
          day,
          limits.globalDailyLimit,
          expiresAt,
          now,
          session,
        );
        if (!globalAllowed) throw new QuotaLimitReachedError();

        const patientAllowed = await incrementCounter(
          db,
          patientCounterId,
          "patient",
          day,
          limits.patientDailyLimit,
          expiresAt,
          now,
          session,
        );
        if (!patientAllowed) throw new QuotaLimitReachedError();
      });
      return true;
    } catch (error) {
      if (error instanceof QuotaLimitReachedError) return false;
      if (
        isDuplicateKeyError(error) &&
        attempt + 1 < MAX_COUNTER_INITIALIZATION_RETRIES
      ) {
        continue;
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  throw new Error("Could not initialize AI triage quota counters.");
}
