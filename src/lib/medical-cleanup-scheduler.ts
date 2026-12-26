import { getMongoConnection } from "../config/database.js";
import {
  cleanupPendingMedicalDocumentDeletions,
  ensureMedicalDocumentIndexes,
  type CleanupResult,
} from "./medical-documents.js";
import { resolveStorageForDocument } from "./medical-storage-service.js";
import { MEDICAL_DOCUMENT_COLLECTION, type MedicalDocumentDocument } from "./medical-documents.js";

/**
 * Retryable scheduled storage cleanup (Phase 16B.4.2)।
 *
 * - `pending_deletion` document-এর storage object মুছে ফেলে।
 * - Multi-instance safe: প্রতিটি document atomic claim করা হয়, তাই দুটি
 *   instance একই document একসঙ্গে প্রসেস করে না।
 * - Idempotent: একই document একাধিকবার প্রসেস হলেও ক্ষতি নেই।
 * - কখনো arbitrary path মোছে না — শুধু DB-তে সংরক্ষিত opaque storageKey।
 */

export interface CleanupRunSummary extends CleanupResult {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

/**
 * একটি cleanup cycle চালাই। প্রতিটি document তার নিজের storage configuration
 * ব্যবহার করে, তাই provider বদলালেও পুরোনো document সঠিকভাবে মোছে।
 */
export async function runMedicalDocumentCleanupCycle(
  limit = 50,
): Promise<CleanupRunSummary> {
  const startedAt = new Date();
  const { db } = await getMongoConnection();
  await ensureMedicalDocumentIndexes(db);

  const collection = db.collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION);
  const pending = await collection
    .find({ status: "pending_deletion", storageDeletedAt: null })
    .limit(limit)
    .toArray();

  // Document-এর নিজের configuration অনুযায়ী storage resolve করি।
  const storageByConfig = new Map<string, Awaited<ReturnType<typeof resolveStorageForDocument>>>();
  const storageAdapter = {
    delete: async (key: string) => {
      // key থেকে document খুঁজে তার storage বের করি — একই key unique।
      const document = pending.find((item) => item.storageKey === key);
      if (!document) throw new Error("Unknown storage key.");
      const cacheKey = document.storageConfigId ? String(document.storageConfigId) : "env";
      let storage = storageByConfig.get(cacheKey);
      if (!storage) {
        storage = await resolveStorageForDocument(db, document);
        storageByConfig.set(cacheKey, storage);
      }
      await storage.delete(key);
    },
  };

  const result = await cleanupPendingMedicalDocumentDeletions(db, storageAdapter, limit);
  const finishedAt = new Date();

  return {
    ...result,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  };
}

let schedulerTimer: NodeJS.Timeout | undefined;

/**
 * Periodic cleanup scheduler — `MEDICAL_CLEANUP_INTERVAL_MS` (default 15 মিনিট)।
 * Server startup-এ একবার চালু হয়; `stopMedicalDocumentCleanupScheduler()` দিয়ে বন্ধ।
 */
export function startMedicalDocumentCleanupScheduler(
  intervalMs = Number(process.env.MEDICAL_CLEANUP_INTERVAL_MS ?? 15 * 60 * 1000),
): void {
  if (schedulerTimer) return;
  if (!Number.isFinite(intervalMs) || intervalMs < 60_000) return;

  schedulerTimer = setInterval(() => {
    void runMedicalDocumentCleanupCycle().catch(() => {
      console.warn("Medical document cleanup cycle failed.");
    });
  }, intervalMs);
  // Timer যেন process exit আটকে না রাখে।
  schedulerTimer.unref?.();
}

export function stopMedicalDocumentCleanupScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = undefined;
  }
}
