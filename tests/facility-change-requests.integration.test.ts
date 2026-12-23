/**
 * Facility change request — isolated MongoDB replica-set integration tests।
 * শুধু TEST_MONGODB_URI (replica set) থাকলে চলে; না থাকলে বা connect না হলে skip।
 * কখনো production DB ব্যবহার করে না — random isolated database তৈরি ও শেষে drop করে।
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoClient, ObjectId, type Db } from "mongodb";

import {
  applyApprovedChangeRequest,
  FACILITY_CHANGE_REQUEST_COLLECTION,
  STALE_CHANGE_REQUEST_ERROR,
  type FacilityChangeRequestDocument,
} from "../src/lib/facility-change-requests.js";
import { FACILITY_COLLECTION } from "../src/lib/facilities.js";

const TEST_URI = process.env.TEST_MONGODB_URI;

/** Replica set না হলে transaction চলে না — তখন test skip। */
async function connectReplicaSet(): Promise<{ client: MongoClient; db: Db } | null> {
  if (!TEST_URI) return null;
  const client = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    await client.connect();
    const hello = await client.db("admin").command({ hello: 1 });
    if (!hello.setName) {
      await client.close();
      return null;
    }
    const dbName = `procare_test_${new ObjectId().toHexString()}`;
    return { client, db: client.db(dbName) };
  } catch {
    await client.close().catch(() => undefined);
    return null;
  }
}

async function withIsolatedDb(
  fn: (db: Db, client: MongoClient) => Promise<void>,
): Promise<void> {
  const connection = await connectReplicaSet();
  if (!connection) return; // infrastructure নেই — skip
  const { client, db } = connection;
  try {
    await fn(db, client);
  } finally {
    await db.dropDatabase().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

function seedDocs(facilityId: ObjectId, requestId: ObjectId, overrides: {
  facility?: Record<string, unknown>;
  proposedChanges?: Record<string, unknown>;
  originalValues?: Record<string, unknown>;
} = {}) {
  const now = new Date();
  const facility = {
    _id: facilityId,
    name: "Old Clinic",
    city: "Dhaka",
    status: "active",
    ...overrides.facility,
  };
  const request: FacilityChangeRequestDocument = {
    _id: requestId,
    facilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: overrides.proposedChanges ?? { name: "New Clinic" },
    originalValues: overrides.originalValues ?? { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  };
  return { facility, request };
}

test("integration: concurrent same-field approvals — only one succeeds", async () => {
  await withIsolatedDb(async (db, client) => {
    const facilityId = new ObjectId();
    const requestA = new ObjectId();
    const requestB = new ObjectId();
    const a = seedDocs(facilityId, requestA, { proposedChanges: { name: "Name A" } });
    const b = seedDocs(facilityId, requestB, { proposedChanges: { name: "Name B" } });
    await db.collection(FACILITY_COLLECTION).insertOne(a.facility);
    await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertMany([a.request, b.request]);

    const run = async (requestId: ObjectId) => {
      const session = client.startSession();
      try {
        let result: Awaited<ReturnType<typeof applyApprovedChangeRequest>> | undefined;
        await session.withTransaction(async () => {
          result = await applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), session);
        });
        return result;
      } catch (error) {
        return { success: false as const, error };
      } finally {
        await session.endSession();
      }
    };

    const results = await Promise.all([run(requestA), run(requestB)]);
    const successes = results.filter((r) => r && r.success === true);
    assert.equal(successes.length, 1, "Exactly one concurrent approval must succeed.");

    const facility = await db.collection(FACILITY_COLLECTION).findOne({ _id: facilityId });
    assert.ok(facility?.name === "Name A" || facility?.name === "Name B");
  });
});

test("integration: independent-field approvals both succeed", async () => {
  await withIsolatedDb(async (db, client) => {
    const facilityId = new ObjectId();
    const requestA = new ObjectId();
    const requestB = new ObjectId();
    const a = seedDocs(facilityId, requestA, { proposedChanges: { name: "New Clinic" } });
    const b = seedDocs(facilityId, requestB, {
      proposedChanges: { city: "Sylhet" },
      originalValues: { city: "Dhaka" },
    });
    await db.collection(FACILITY_COLLECTION).insertOne(a.facility);
    await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertMany([a.request, b.request]);

    for (const requestId of [requestA, requestB]) {
      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          const result = await applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), session);
          assert.equal(result.success, true);
        });
      } finally {
        await session.endSession();
      }
    }

    const facility = await db.collection(FACILITY_COLLECTION).findOne({ _id: facilityId });
    assert.equal(facility?.name, "New Clinic");
    assert.equal(facility?.city, "Sylhet");
  });
});

test("integration: stale originalValues conflicts and rolls back", async () => {
  await withIsolatedDb(async (db, client) => {
    const facilityId = new ObjectId();
    const requestId = new ObjectId();
    const { facility, request } = seedDocs(facilityId, requestId, {
      facility: { name: "Changed Elsewhere" },
    });
    await db.collection(FACILITY_COLLECTION).insertOne(facility);
    await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

    const session = client.startSession();
    try {
      await assert.rejects(
        () => session.withTransaction(async () => {
          await applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), session);
        }),
        (error: unknown) =>
          error instanceof Error && error.message === STALE_CHANGE_REQUEST_ERROR,
      );
    } finally {
      await session.endSession();
    }

    const stored = await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).findOne({ _id: requestId });
    assert.equal(stored?.status, "pending");
    const storedFacility = await db.collection(FACILITY_COLLECTION).findOne({ _id: facilityId });
    assert.equal(storedFacility?.name, "Changed Elsewhere");
  });
});

test("integration: failed approval rolls back request status", async () => {
  await withIsolatedDb(async (db, client) => {
    const facilityId = new ObjectId();
    const requestId = new ObjectId();
    const { request } = seedDocs(facilityId, requestId);
    // Facility নেই — approval fail হবে।
    await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

    const session = client.startSession();
    try {
      await assert.rejects(
        () => session.withTransaction(async () => {
          await applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), session);
        }),
        (error: unknown) => error instanceof Error && error.message === "facility_missing",
      );
    } finally {
      await session.endSession();
    }

    const stored = await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).findOne({ _id: requestId });
    assert.equal(stored?.status, "pending");
  });
});
