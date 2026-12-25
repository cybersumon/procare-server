import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { applyBasisPoints, percentageToBasisPoints } from "./money.js";

export const COMMISSION_CONFIG_COLLECTION = "commission_configs";

export interface CommissionConfigDocument {
  _id: ObjectId;
  /** Percentage (0–100) — basis points-এ সংরক্ষিত (10000 = 100%)। */
  percentageBps: number;
  /** Optional fixed commission per transaction (minor units/paisa)। */
  fixedMinor: number;
  effectiveFrom: Date;
  active: boolean;
  note: string | null;
  createdBy: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

/** একটি transaction-এ snapshot করা commission হিসাব (immutable)। */
export interface CommissionSnapshot {
  configId: string | null;
  percentageBps: number;
  fixedMinor: number;
  commissionMinor: number;
  netMinor: number;
  grossMinor: number;
  calculatedAt: Date;
}

export const commissionConfigSchema = z
  .object({
    percentage: z.coerce.number().min(0).max(100),
    fixed: z.coerce.number().min(0).max(100_000).optional(),
    effectiveFrom: z.coerce.date().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export type CommissionConfigInput = z.infer<typeof commissionConfigSchema>;

export function serializeCommissionConfig(doc: CommissionConfigDocument) {
  return {
    id: String(doc._id),
    percentage: doc.percentageBps / 100,
    fixed: doc.fixedMinor / 100,
    effectiveFrom: doc.effectiveFrom,
    active: doc.active,
    note: doc.note ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * নির্দিষ্ট সময়ে প্রযোজ্য active commission config খুঁজি।
 * effectiveFrom <= at এবং active — সর্বশেষ effectiveFrom জেতে।
 */
export async function resolveCommissionConfig(
  db: Db,
  at: Date,
): Promise<CommissionConfigDocument | null> {
  await ensureCommissionIndexes(db);
  return db
    .collection<CommissionConfigDocument>(COMMISSION_CONFIG_COLLECTION)
    .findOne(
      { active: true, effectiveFrom: { $lte: at } },
      { sort: { effectiveFrom: -1, _id: -1 } },
    );
}

/**
 * Commission snapshot হিসাব করি — gross amount (minor unit) থেকে।
 * config না থাকলে commission 0 (historical breakdown unavailable হিসেবে চিহ্নিত)।
 */
export function calculateCommissionSnapshot(
  grossMinor: number,
  config: CommissionConfigDocument | null,
  at: Date,
): CommissionSnapshot {
  if (!config) {
    return {
      configId: null,
      percentageBps: 0,
      fixedMinor: 0,
      commissionMinor: 0,
      netMinor: grossMinor,
      grossMinor,
      calculatedAt: at,
    };
  }
  const percentagePart = applyBasisPoints(grossMinor, config.percentageBps);
  const commissionMinor = Math.min(grossMinor, percentagePart + config.fixedMinor);
  return {
    configId: String(config._id),
    percentageBps: config.percentageBps,
    fixedMinor: config.fixedMinor,
    commissionMinor,
    netMinor: grossMinor - commissionMinor,
    grossMinor,
    calculatedAt: at,
  };
}

/** Percentage input → basis points (validation সহ)। */
export function normalizeCommissionInput(input: CommissionConfigInput): {
  percentageBps: number;
  fixedMinor: number;
} {
  return {
    percentageBps: percentageToBasisPoints(input.percentage),
    fixedMinor: Math.round((input.fixed ?? 0) * 100),
  };
}

let commissionIndexesPromise: Promise<void> | undefined;

export function ensureCommissionIndexes(db: Db): Promise<void> {
  commissionIndexesPromise ??= Promise.all([
    db
      .collection(COMMISSION_CONFIG_COLLECTION)
      .createIndex({ active: 1, effectiveFrom: -1 }),
    db
      .collection(COMMISSION_CONFIG_COLLECTION)
      .createIndex({ createdAt: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      commissionIndexesPromise = undefined;
      throw error;
    });

  return commissionIndexesPromise;
}
