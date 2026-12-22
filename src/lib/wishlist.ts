import { MongoServerError, ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

import {
  DOCTOR_COLLECTION,
  ensureDoctorIndexes,
  getPublicDoctorTotal,
  publicDoctorAccountEligibilityStages,
  publicDoctorProjection,
  publicDoctorReviewStatsStages,
} from "./doctor-verification.js";

export const WISHLIST_COLLECTION = "wishlists";

export const wishlistQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(1_000_000).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

export type WishlistQuery = z.infer<typeof wishlistQuerySchema>;

export interface WishlistDocument extends Document {
  _id: ObjectId;
  patientId: ObjectId;
  doctorId: ObjectId;
  createdAt: Date;
}

let wishlistIndexesPromise: Promise<void> | undefined;

export function ensureWishlistIndexes(db: Db): Promise<void> {
  wishlistIndexesPromise ??= Promise.all([
    db.collection(WISHLIST_COLLECTION).createIndex(
      { patientId: 1, doctorId: 1 },
      { unique: true, name: "wishlist_patient_doctor_unique" },
    ),
    db.collection(WISHLIST_COLLECTION).createIndex(
      { patientId: 1, createdAt: -1, _id: -1 },
      { name: "wishlist_patient_created" },
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      wishlistIndexesPromise = undefined;
      throw error;
    });

  return wishlistIndexesPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    (error instanceof MongoServerError && error.code === 11000) ||
    (error instanceof Error && "code" in error && error.code === 11000)
  );
}

export async function isEligibleFavoriteDoctor(db: Db, doctorId: ObjectId): Promise<boolean> {
  await ensureDoctorIndexes(db);
  const [doctor] = await db.collection(DOCTOR_COLLECTION).aggregate([
    {
      $match: {
        _id: doctorId,
        verificationStatus: "approved",
        verifiedBadge: true,
      },
    },
    ...publicDoctorAccountEligibilityStages(),
    { $project: { _id: 1 } },
  ]).toArray();
  return Boolean(doctor);
}

export async function addWishlistDoctor(
  db: Db,
  patientId: ObjectId,
  doctorId: ObjectId,
): Promise<"created" | "existing" | "ineligible"> {
  await ensureWishlistIndexes(db);
  if (!(await isEligibleFavoriteDoctor(db, doctorId))) return "ineligible";

  const collection = db.collection<WishlistDocument>(WISHLIST_COLLECTION);
  const filter = { patientId, doctorId };
  try {
    const result = await collection.updateOne(
      filter,
      {
        $setOnInsert: {
          _id: new ObjectId(),
          patientId,
          doctorId,
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    return result.upsertedCount === 1 ? "created" : "existing";
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await collection.findOne(filter, { projection: { _id: 1 } });
    if (existing) return "existing";
    throw error;
  }
}

export async function removeWishlistDoctor(
  db: Db,
  patientId: ObjectId,
  doctorId: ObjectId,
): Promise<boolean> {
  await ensureWishlistIndexes(db);
  const result = await db
    .collection<WishlistDocument>(WISHLIST_COLLECTION)
    .deleteOne({ patientId, doctorId });
  return result.deletedCount === 1;
}

export async function isDoctorWishlisted(
  db: Db,
  patientId: ObjectId,
  doctorId: ObjectId,
): Promise<boolean> {
  await ensureWishlistIndexes(db);
  return Boolean(
    await db
      .collection<WishlistDocument>(WISHLIST_COLLECTION)
      .findOne({ patientId, doctorId }, { projection: { _id: 1 } }),
  );
}

function doctorLookupPipeline(includeReviewStats: boolean): Document[] {
  return [
    {
      $match: {
        $expr: { $eq: ["$_id", "$$doctorId"] },
        verificationStatus: "approved",
        verifiedBadge: true,
      },
    },
    ...publicDoctorAccountEligibilityStages(),
    ...(includeReviewStats ? publicDoctorReviewStatsStages() : []),
    { $project: includeReviewStats ? publicDoctorProjection : { _id: 1 } },
  ];
}

export function buildWishlistPipelines(
  patientId: ObjectId,
  query: WishlistQuery,
): { data: Document[]; count: Document[] } {
  const wishlistMatch: Document = { $match: { patientId } };
  const doctorLookup = (includeReviewStats: boolean): Document => ({
    $lookup: {
      from: DOCTOR_COLLECTION,
      let: { doctorId: "$doctorId" },
      pipeline: doctorLookupPipeline(includeReviewStats),
      as: "doctor",
    },
  });

  return {
    data: [
      wishlistMatch,
      { $sort: { createdAt: -1, _id: -1 } },
      doctorLookup(true),
      { $unwind: "$doctor" },
      {
        $replaceRoot: {
          newRoot: {
            $mergeObjects: [
              "$doctor",
              { favoritedAt: "$createdAt", wishlistId: "$_id" },
            ],
          },
        },
      },
      { $sort: { favoritedAt: -1, wishlistId: -1 } },
      { $skip: (query.page - 1) * query.limit },
      { $limit: query.limit },
      { $project: { wishlistId: 0 } },
    ],
    count: [
      wishlistMatch,
      doctorLookup(false),
      { $unwind: "$doctor" },
      { $count: "total" },
    ],
  };
}

export async function listWishlistDoctors(
  db: Db,
  patientId: ObjectId,
  query: WishlistQuery,
) {
  await Promise.all([ensureWishlistIndexes(db), ensureDoctorIndexes(db)]);
  const pipelines = buildWishlistPipelines(patientId, query);
  const collection = db.collection(WISHLIST_COLLECTION);
  const [data, countResult] = await Promise.all([
    collection.aggregate(pipelines.data).toArray(),
    collection.aggregate(pipelines.count).toArray(),
  ]);
  return {
    data,
    total: getPublicDoctorTotal(countResult),
    page: query.page,
    limit: query.limit,
  };
}
