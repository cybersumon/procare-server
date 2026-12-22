import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId, type Db, type Document } from "mongodb";

import app from "../src/index.js";
import {
  addWishlistDoctor,
  buildWishlistPipelines,
  isDoctorWishlisted,
  isEligibleFavoriteDoctor,
  listWishlistDoctors,
  removeWishlistDoctor,
  wishlistQuerySchema,
  type WishlistDocument,
} from "../src/lib/wishlist.js";
import { publicDoctorProjection } from "../src/lib/doctor-verification.js";

interface DoctorFixture extends Document {
  _id: ObjectId;
  eligible: boolean;
  id: string;
  userId: string;
  name: string;
  specialty: string;
  averageRating: number | null;
  reviewCount: number;
}

function createMemoryDb(initialDoctors: DoctorFixture[] = []) {
  const wishlist: WishlistDocument[] = [];
  const doctors = new Map(initialDoctors.map((doctor) => [String(doctor._id), doctor]));
  const indexes: Array<{ keys: Document; options: Document }> = [];
  let duplicateUpserts = false;

  const wishlistCollection = {
    createIndex: async (keys: Document, options: Document = {}) => {
      indexes.push({ keys, options });
      return String(options.name ?? "index");
    },
    updateOne: async (filter: Document, update: Document, options?: Document) => {
      if (duplicateUpserts) {
        duplicateUpserts = false;
        const error = new Error("duplicate key") as Error & { code: number };
        error.code = 11000;
        throw error;
      }
      const existing = wishlist.find((entry) =>
        entry.patientId.equals(filter.patientId as ObjectId) &&
        entry.doctorId.equals(filter.doctorId as ObjectId),
      );
      if (existing) return { matchedCount: 1, modifiedCount: 0, upsertedCount: 0 };
      if (!options?.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      const fields = update.$setOnInsert as WishlistDocument;
      wishlist.push(fields);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
    findOne: async (filter: Document) => {
      const found = wishlist.find((entry) =>
        entry.patientId.equals(filter.patientId as ObjectId) &&
        entry.doctorId.equals(filter.doctorId as ObjectId),
      );
      return found ? { ...found } : null;
    },
    deleteOne: async (filter: Document) => {
      const index = wishlist.findIndex((entry) =>
        entry.patientId.equals(filter.patientId as ObjectId) &&
        entry.doctorId.equals(filter.doctorId as ObjectId),
      );
      if (index < 0) return { deletedCount: 0 };
      wishlist.splice(index, 1);
      return { deletedCount: 1 };
    },
    aggregate: (pipeline: Document[]) => ({
      async toArray() {
        const firstMatch = pipeline[0]?.$match as Document | undefined;
        const patientId = firstMatch?.patientId as ObjectId | undefined;

        if (patientId) {
          const isCount = pipeline.some((stage) => "$count" in stage);
          const skipStage = pipeline.find((stage) => "$skip" in stage);
          const limitStage = pipeline.find((stage) => "$limit" in stage);
          const eligible = wishlist
            .filter((entry) => entry.patientId.equals(patientId))
            .filter((entry) => doctors.get(String(entry.doctorId))?.eligible)
            .sort((first, second) =>
              second.createdAt.getTime() - first.createdAt.getTime() ||
              String(second._id).localeCompare(String(first._id)),
            );
          if (isCount) return [{ total: eligible.length }];
          const skip = skipStage?.$skip as number | undefined;
          const limit = limitStage?.$limit as number | undefined;
          return eligible
            .slice(skip ?? 0, (skip ?? 0) + (limit ?? eligible.length))
            .map((entry) => {
              const doctor = doctors.get(String(entry.doctorId));
              if (!doctor) return null;
              return {
                id: doctor.id,
                userId: doctor.userId,
                name: doctor.name,
                specialty: doctor.specialty,
                averageRating: doctor.averageRating,
                reviewCount: doctor.reviewCount,
                favoritedAt: entry.createdAt,
              };
            })
            .filter((item) => item !== null);
        }

        const idMatch = pipeline.find((stage) => "$match" in stage)?.$match as Document | undefined;
        const requestedId = idMatch?._id as ObjectId | undefined;
        const doctor = requestedId ? doctors.get(String(requestedId)) : undefined;
        return doctor?.eligible ? [{ _id: doctor._id }] : [];
      },
    }),
  };

  const db = {
    collection: (name: string) =>
      name === "wishlists"
        ? wishlistCollection
        : {
            createIndex: wishlistCollection.createIndex,
            aggregate: wishlistCollection.aggregate,
          },
  } as unknown as Db;

  return {
    db,
    wishlist,
    doctors,
    indexes,
    simulateDuplicateUpsert() {
      duplicateUpserts = true;
    },
  };
}

function doctorFixture(doctorId: ObjectId, eligible = true): DoctorFixture {
  return {
    _id: doctorId,
    eligible,
    id: String(doctorId),
    userId: String(new ObjectId()),
    name: "Dr. Demo",
    specialty: "Cardiology",
    averageRating: 4.5,
    reviewCount: 2,
  };
}

test("wishlist query validation and aggregation reuse public doctor safety and pagination", () => {
  assert.deepEqual(wishlistQuerySchema.parse({}), { page: 1, limit: 20 });
  assert.equal(wishlistQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(wishlistQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(wishlistQuerySchema.safeParse({ extra: true }).success, false);

  const patientId = new ObjectId();
  const pipelines = buildWishlistPipelines(patientId, { page: 3, limit: 5 });
  assert.deepEqual(pipelines.data[0], { $match: { patientId } });
  assert.deepEqual(pipelines.data.find((stage) => "$skip" in stage), { $skip: 10 });
  assert.deepEqual(pipelines.data.find((stage) => "$limit" in stage), { $limit: 5 });
  const lookup = pipelines.data.find((stage) => "$lookup" in stage)?.$lookup as Document;
  const doctorStages = lookup.pipeline as Document[];
  assert.deepEqual(doctorStages[0]?.$match, {
    $expr: { $eq: ["$_id", "$$doctorId"] },
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  assert.ok(doctorStages.some((stage) => "$addFields" in stage));
  assert.deepEqual(doctorStages[doctorStages.length - 1], {
    $project: publicDoctorProjection,
  });
});

test("wishlist add is eligible-only, patient-scoped, idempotent, and concurrency-safe", async () => {
  const doctorId = new ObjectId();
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const ineligibleDoctorId = new ObjectId();
  const { db, wishlist, indexes, simulateDuplicateUpsert } = createMemoryDb([
    doctorFixture(doctorId),
    doctorFixture(ineligibleDoctorId, false),
  ]);

  const results = await Promise.all([
    addWishlistDoctor(db, patientId, doctorId),
    addWishlistDoctor(db, patientId, doctorId),
    addWishlistDoctor(db, patientId, doctorId),
  ]);
  assert.equal(results.filter((result) => result === "created").length, 1);
  assert.equal(results.filter((result) => result === "existing").length, 2);
  assert.equal(wishlist.length, 1);
  assert.ok(indexes.some((index) =>
    index.options.unique === true &&
    JSON.stringify(index.keys) === JSON.stringify({ patientId: 1, doctorId: 1 }),
  ));
  assert.equal(await addWishlistDoctor(db, otherPatientId, doctorId), "created");
  assert.equal(await isDoctorWishlisted(db, patientId, doctorId), true);
  assert.equal(await isDoctorWishlisted(db, otherPatientId, doctorId), true);

  assert.equal(await isEligibleFavoriteDoctor(db, ineligibleDoctorId), false);
  assert.equal(await addWishlistDoctor(db, patientId, ineligibleDoctorId), "ineligible");

  simulateDuplicateUpsert();
  assert.equal(await addWishlistDoctor(db, patientId, doctorId), "existing");
  assert.equal(wishlist.length, 2);
});

test("wishlist listing paginates eligible public doctor data and unavailable favorites can be removed", async () => {
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const doctorIds = [new ObjectId(), new ObjectId(), new ObjectId()];
  const { db, wishlist, doctors } = createMemoryDb(doctorIds.map((id) =>
    doctorFixture(id),
  ));

  for (const doctorId of doctorIds) {
    await addWishlistDoctor(db, patientId, doctorId);
  }
  const unavailableDoctorId = doctorIds[1];
  assert.ok(unavailableDoctorId);
  const unavailable = doctors.get(String(unavailableDoctorId));
  assert.ok(unavailable);
  unavailable.eligible = false;

  const otherPatientDoctorId = doctorIds[0];
  assert.ok(otherPatientDoctorId);
  await addWishlistDoctor(db, otherPatientId, otherPatientDoctorId);

  const result = await listWishlistDoctors(db, patientId, { page: 1, limit: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.data.length, 1);
  assert.equal(result.page, 1);
  assert.equal(result.limit, 1);
  assert.equal(result.data[0]?.name, "Dr. Demo");
  assert.equal(result.data[0]?.averageRating, 4.5);
  assert.equal("_id" in (result.data[0] ?? {}), false);
  assert.equal("eligible" in (result.data[0] ?? {}), false);

  assert.equal(await isDoctorWishlisted(db, patientId, unavailableDoctorId), true);
  assert.equal((await listWishlistDoctors(db, patientId, { page: 1, limit: 5 })).total, 2);
  assert.equal(await removeWishlistDoctor(db, patientId, unavailableDoctorId), true);
  assert.equal(await removeWishlistDoctor(db, patientId, unavailableDoctorId), false);
  assert.equal(await isDoctorWishlisted(db, patientId, unavailableDoctorId), false);
  assert.equal(await removeWishlistDoctor(db, otherPatientId, otherPatientDoctorId), true);
  assert.equal(await isDoctorWishlisted(db, patientId, otherPatientDoctorId), true);
  assert.equal(wishlist.length, 2);
});

test("wishlist endpoints require an authenticated user and do not cache private responses", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/api/wishlist`;
  const doctorId = new ObjectId();
  const requests: Array<{ path: string; method: string }> = [
    { path: "", method: "GET" },
    { path: `/${doctorId}`, method: "POST" },
    { path: `/${doctorId}`, method: "DELETE" },
    { path: `/${doctorId}/status`, method: "GET" },
  ];

  for (const request of requests) {
    const response = await fetch(`${baseUrl}${request.path}`, { method: request.method });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});
