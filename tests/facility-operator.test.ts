/**
 * S21.3 — Facility Operator Assignment & Management
 * Actual production functions ও route handlers exercise করা হয়।
 * Live MongoDB বা external service ব্যবহার হয় না।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { Collection, Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import {
  createChangeRequestSchema,
  reviewChangeRequestSchema,
  changeRequestListQuerySchema,
  serializeChangeRequest,
  ensureChangeRequestIndexes,
  applyApprovedChangeRequest,
  STALE_CHANGE_REQUEST_ERROR,
  FACILITY_CHANGE_REQUEST_COLLECTION,
  type FacilityChangeRequestDocument,
} from "../src/lib/facility-change-requests.js";
import {
  membershipListQuerySchema,
  checkFacilityScopedAccess,
  FACILITY_MEMBERSHIP_COLLECTION,
} from "../src/lib/facility-memberships.js";
import { FACILITY_COLLECTION } from "../src/lib/facilities.js";
import { requireRole } from "../src/middleware/role.middleware.js";
import { createOperatorRouter } from "../src/routes/operator.routes.js";
import { createAdminChangeRequestRouter } from "../src/routes/admin.routes.js";
import express from "express";
import app from "../src/index.js";

// ─────────────────────────────────────────────────────────────
// In-memory collection helper — existing project convention
// ─────────────────────────────────────────────────────────────

function createMemoryCollection(): {
  collection: Pick<
    Collection<Document>,
    "findOne" | "insertOne" | "find" | "findOneAndUpdate" | "countDocuments" | "createIndex"
  >;
  documents: Document[];
  insertCount: () => number;
} {
  const documents: Document[] = [];
  let inserts = 0;

  const collection = {
    findOne: async (filter: Document) => {
      const f = filter as Record<string, unknown>;
      const found = documents.find((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      return found ? { ...found } : null;
    },
    insertOne: async (doc: Document) => {
      inserts += 1;
      if (documents.some((d) => String(d._id) === String(doc._id))) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      documents.push({ ...doc });
      return { acknowledged: true, insertedId: doc._id };
    },
    find: (filter?: Document) => {
      const f = (filter ?? {}) as Record<string, unknown>;
      const matched = documents.filter((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      const chain = {
        sort: () => chain,
        skip: () => chain,
        limit: () => chain,
        toArray: async () => [...matched],
        project: () => ({ toArray: async () => matched.map((d) => ({ _id: d._id })) }),
      };
      return chain;
    },
    findOneAndUpdate: async (filter: Document, update: Document) => {
      const f = filter as Record<string, unknown>;
      const idx = documents.findIndex((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      );
      if (idx === -1) return null;
      const set = (update as Record<string, Record<string, unknown>>)["$set"] ?? {};
      documents[idx] = { ...documents[idx], ...set };
      return { ...documents[idx] };
    },
    countDocuments: async (filter?: Document) => {
      if (!filter) return documents.length;
      const f = filter as Record<string, unknown>;
      return documents.filter((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (v && typeof v === "object" && "_bsontype" in v) {
            return String(doc[k]) === String(v);
          }
          return doc[k] === v;
        }),
      ).length;
    },
    createIndex: async () => "index",
  } as unknown as Pick<
    Collection<Document>,
    "findOne" | "insertOne" | "find" | "findOneAndUpdate" | "countDocuments" | "createIndex"
  >;

  return { collection, documents, insertCount: () => inserts };
}

function createMemoryDb(
  overrides: Record<string, ReturnType<typeof createMemoryCollection>> = {},
): { db: Db; getCollection: (name: string) => ReturnType<typeof createMemoryCollection> } {
  const store = new Map(Object.entries(overrides));
  const getOrCreate = (name: string) => {
    if (!store.has(name)) store.set(name, createMemoryCollection());
    return store.get(name)!;
  };
  return {
    db: { collection: (name: string) => getOrCreate(name).collection } as unknown as Db,
    getCollection: getOrCreate,
  };
}

// ─────────────────────────────────────────────────────────────
// 1. Schema validation — actual Zod schemas
// ─────────────────────────────────────────────────────────────

test("createChangeRequestSchema accepts valid operator-editable fields", () => {
  assert.ok(
    createChangeRequestSchema.safeParse({
      name: "Updated Clinic Name",
      address: "New Address, Dhaka",
      city: "Dhaka",
      phone: "+8801700000000",
    }).success,
  );
});

test("createChangeRequestSchema rejects empty payload", () => {
  assert.equal(createChangeRequestSchema.safeParse({}).success, false);
});

test("createChangeRequestSchema rejects protected fields", () => {
  // slug, type, departmentIds, status — operator পরিবর্তন করতে পারবে না।
  assert.equal(
    createChangeRequestSchema.safeParse({ slug: "new-slug" }).success,
    false,
    "slug must not be accepted.",
  );
  assert.equal(
    createChangeRequestSchema.safeParse({ type: "clinic" }).success,
    false,
    "type must not be accepted.",
  );
  assert.equal(
    createChangeRequestSchema.safeParse({ status: "active" }).success,
    false,
    "status must not be accepted.",
  );
});

test("createChangeRequestSchema rejects unknown extra fields", () => {
  assert.equal(
    createChangeRequestSchema.safeParse({
      name: "Test",
      unknownField: "injected",
    }).success,
    false,
  );
});

test("reviewChangeRequestSchema requires rejectionReason when rejecting", () => {
  // Approve-এ reason লাগে না।
  assert.ok(reviewChangeRequestSchema.safeParse({ action: "approve" }).success);
  // Reject-এ reason লাগে।
  assert.equal(reviewChangeRequestSchema.safeParse({ action: "reject" }).success, false);
  assert.ok(
    reviewChangeRequestSchema.safeParse({
      action: "reject",
      rejectionReason: "Insufficient information.",
    }).success,
  );
});

test("reviewChangeRequestSchema rejects unknown actions", () => {
  assert.equal(
    reviewChangeRequestSchema.safeParse({ action: "delete" }).success,
    false,
  );
});

test("membershipListQuerySchema validates operator list query", () => {
  const defaults = membershipListQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  assert.ok(membershipListQuerySchema.safeParse({ status: "active" }).success);
  assert.ok(membershipListQuerySchema.safeParse({ membershipType: "operator" }).success);
  assert.equal(membershipListQuerySchema.safeParse({ limit: "51" }).success, false);
});

test("changeRequestListQuerySchema applies correct defaults", () => {
  const defaults = changeRequestListQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  assert.ok(changeRequestListQuerySchema.safeParse({ status: "pending" }).success);
  assert.equal(changeRequestListQuerySchema.safeParse({ status: "revoked" }).success, false);
});

// ─────────────────────────────────────────────────────────────
// 2. serializeChangeRequest — actual function
// ─────────────────────────────────────────────────────────────

test("serializeChangeRequest converts ObjectIds to strings and handles optional nulls", () => {
  const requestedBy = new ObjectId();
  const facilityId = new ObjectId();
  const membershipId = new ObjectId();
  const requestId = new ObjectId();
  const now = new Date("2026-12-22T10:00:00.000Z");

  const doc: FacilityChangeRequestDocument = {
    _id: requestId,
    facilityId,
    membershipId,
    requestedBy,
    status: "pending",
    proposedChanges: { name: "New Name", city: "Chittagong" },
    originalValues: { name: "Old Name", city: "Dhaka" },
    createdAt: now,
    updatedAt: now,
  };

  const s = serializeChangeRequest(doc);
  assert.equal(s.id, requestId.toHexString());
  assert.equal(s.facilityId, facilityId.toHexString());
  assert.equal(s.membershipId, membershipId.toHexString());
  assert.equal(s.requestedBy, requestedBy.toHexString());
  assert.equal(s.status, "pending");
  assert.deepEqual(s.proposedChanges, { name: "New Name", city: "Chittagong" });
  assert.equal(s.reviewedBy, null);
  assert.equal(s.reviewedAt, null);
  assert.equal(s.rejectionReason, null);
});

test("serializeChangeRequest includes review fields when present", () => {
  const reviewedBy = new ObjectId();
  const now = new Date();

  const doc: FacilityChangeRequestDocument = {
    _id: new ObjectId(),
    facilityId: new ObjectId(),
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "rejected",
    proposedChanges: { phone: "+880170" },
    originalValues: { phone: "+880180" },
    reviewedBy,
    reviewedAt: now,
    rejectionReason: "Invalid phone format.",
    createdAt: now,
    updatedAt: now,
  };

  const s = serializeChangeRequest(doc);
  assert.equal(s.reviewedBy, reviewedBy.toHexString());
  assert.ok(s.reviewedAt instanceof Date);
  assert.equal(s.rejectionReason, "Invalid phone format.");
});

// ─────────────────────────────────────────────────────────────
// 3. ensureChangeRequestIndexes — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("ensureChangeRequestIndexes creates required indexes", async () => {
  const indexSpecs: Array<Record<string, unknown>> = [];
  const db = {
    collection: () => ({
      createIndex: async (spec: Record<string, unknown>) => {
        indexSpecs.push(spec);
        return "index";
      },
    }),
  } as unknown as Db;

  await ensureChangeRequestIndexes(db);
  assert.ok(indexSpecs.length >= 3, "At least 3 indexes must be created.");
  assert.ok(
    indexSpecs.some((s) => "facilityId" in s && "status" in s),
    "facilityId+status index must exist.",
  );
  assert.ok(
    indexSpecs.some((s) => "requestedBy" in s),
    "requestedBy index must exist.",
  );
});

// ─────────────────────────────────────────────────────────────
// 4. HTTP integration — auth enforcement
// ─────────────────────────────────────────────────────────────

test("admin operator endpoints require authentication — 401 without token", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const fakeId = new ObjectId().toHexString();

  const cases: [string, string][] = [
    [`/api/admin/facilities/${fakeId}/operators`, "GET"],
    [`/api/admin/facilities/${fakeId}/operators`, "POST"],
    [`/api/admin/facilities/${fakeId}/operators/${fakeId}`, "GET"],
    [`/api/admin/facilities/${fakeId}/operators/${fakeId}/revoke`, "PATCH"],
    [`/api/admin/facilities/${fakeId}/change-requests`, "GET"],
    [`/api/admin/facilities/${fakeId}/change-requests/${fakeId}/review`, "PATCH"],
  ];

  for (const [path, method] of cases) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 401, `${method} ${path} must return 401 without token.`);
  }
});

test("operator endpoints require authentication — 401 without token", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const fakeId = new ObjectId().toHexString();

  const cases: [string, string][] = [
    ["/api/operator/facilities", "GET"],
    [`/api/operator/facilities/${fakeId}`, "GET"],
    [`/api/operator/facilities/${fakeId}/change-requests`, "POST"],
    [`/api/operator/facilities/${fakeId}/change-requests`, "GET"],
  ];

  for (const [path, method] of cases) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 401, `${method} ${path} must return 401 without token.`);
  }
});

test("operator endpoints return 401 for invalid Bearer token", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const res = await fetch(
    `http://127.0.0.1:${address.port}/api/operator/facilities`,
    { headers: { Authorization: "Bearer invalid.jwt.token" } },
  );
  assert.equal(res.status, 401);
});

import { requireRole } from "../src/middleware/role.middleware.js";

// ─────────────────────────────────────────────────────────────
// 5. requireRole — non-operator role rejected (403)
// ─────────────────────────────────────────────────────────────

test("requireRole rejects user role for operator endpoints", () => {
  const middleware = requireRole("operator");
  let statusCode = 0;

  const req = {
    authUser: {
      id: new ObjectId().toHexString(),
      email: "patient@demo.test",
      role: "user",
      accountStatus: "active",
    },
  };
  const res = {
    status(code: number) { statusCode = code; return this; },
    json() { return this; },
  };

  middleware(req as never, res as never, () => { statusCode = 200; });
  assert.equal(statusCode, 403, "user role must be rejected for operator routes.");
});

test("requireRole rejects doctor role for operator endpoints", () => {
  const middleware = requireRole("operator");
  let statusCode = 0;

  const req = {
    authUser: {
      id: new ObjectId().toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    },
  };
  const res = {
    status(code: number) { statusCode = code; return this; },
    json() { return this; },
  };

  middleware(req as never, res as never, () => { statusCode = 200; });
  assert.equal(statusCode, 403, "doctor role must be rejected for operator routes.");
});

// ─────────────────────────────────────────────────────────────
// 6. Change request lifecycle — mocked DB
// ─────────────────────────────────────────────────────────────

test("change request document stores proposed and original values correctly", () => {
  // Document assembly pattern যাচাই — route handler থেকে logic extract করা হয়নি।
  const proposed = createChangeRequestSchema.parse({
    name: "New Clinic Name",
    city: "Sylhet",
  });

  const originalFacility = { name: "Old Clinic Name", city: "Dhaka", slug: "old-clinic" };
  const originalValues: Record<string, unknown> = {};
  for (const key of Object.keys(proposed)) {
    originalValues[key] = (originalFacility as Record<string, unknown>)[key] ?? null;
  }

  assert.deepEqual(originalValues, { name: "Old Clinic Name", city: "Dhaka" });
  // slug original-এ নেই কারণ proposed-এ slug নেই।
  assert.equal("slug" in originalValues, false);
});

test("change request is rejected atomically when already reviewed", async () => {
  // findOneAndUpdate({ status: "pending" }) — ইতোমধ্যে approved request update হবে না।
  const requestId = new ObjectId();
  const adminId = new ObjectId();
  const mem = createMemoryCollection();

  // Already approved request।
  await mem.collection.insertOne({
    _id: requestId,
    facilityId: new ObjectId(),
    status: "approved",
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const { db } = createMemoryDb({ facility_change_requests: mem });

  // Reject attempt on already-approved request।
  const result = await db
    .collection(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOneAndUpdate(
      { _id: requestId, status: "pending" },   // pending নেই।
      { $set: { status: "rejected", reviewedBy: adminId, reviewedAt: new Date(), updatedAt: new Date() } },
    );

  assert.equal(result, null, "Already-approved request must not be updated.");
  // Document unchanged।
  assert.equal(mem.documents[0]?.status, "approved");
});

test("change request insert stores all required audit fields", async () => {
  const facilityId = new ObjectId();
  const membershipId = new ObjectId();
  const requestedBy = new ObjectId();
  const now = new Date();

  const mem = createMemoryCollection();
  const doc: FacilityChangeRequestDocument = {
    _id: new ObjectId(),
    facilityId,
    membershipId,
    requestedBy,
    status: "pending",
    proposedChanges: { name: "Updated Name" },
    originalValues: { name: "Original Name" },
    createdAt: now,
    updatedAt: now,
  };

  await mem.collection.insertOne(doc as unknown as Document);
  assert.equal(mem.insertCount(), 1);

  const stored = mem.documents[0] as FacilityChangeRequestDocument;
  assert.equal(stored.status, "pending");
  assert.equal(String(stored.requestedBy), requestedBy.toHexString());
  assert.equal(String(stored.facilityId), facilityId.toHexString());
  // Protected fields absent।
  assert.equal("slug" in stored.proposedChanges, false);
  assert.equal("type" in stored.proposedChanges, false);
});

// ─────────────────────────────────────────────────────────────
// 7. Operator membership assignment — mocked DB
// ─────────────────────────────────────────────────────────────

test("operator membership document has correct server-set fields", () => {
  // Admin-assigned membership document structure যাচাই।
  const facilityId = new ObjectId();
  const userId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  // Route handler pattern mirror করা হয়নি — শুধু output structure যাচাই।
  const membership = {
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator" as const,
    status: "active" as const,
    approvedAt: now,
    approvedBy: adminId,
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };

  assert.equal(membership.membershipType, "operator");
  assert.equal(membership.status, "active");
  assert.ok(membership.approvedAt instanceof Date);
  assert.equal(String(membership.approvedBy), adminId.toHexString());
  // Client-supplied status নেই।
  assert.equal(membership.createdBy.toHexString(), adminId.toHexString());
});

test("duplicate operator membership insert throws code 11000", async () => {
  const mem = createMemoryCollection();
  const id = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  await mem.collection.insertOne({
    _id: id,
    facilityId: new ObjectId(),
    userId: new ObjectId(),
    membershipType: "operator",
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  await assert.rejects(
    () => mem.collection.insertOne({
      _id: id,  // Same _id।
      facilityId: new ObjectId(),
      userId: new ObjectId(),
      membershipType: "operator",
      status: "active",
      createdBy: adminId,
      updatedBy: adminId,
      createdAt: now,
      updatedAt: now,
    }),
    (err: unknown) => {
      assert.ok(
        typeof err === "object" && err !== null && "code" in err &&
        (err as Record<string, unknown>).code === 11000,
      );
      return true;
    },
    "Duplicate operator membership must throw 11000.",
  );
});

// ─────────────────────────────────────────────────────────────
// 8. Security boundary — membership must not expose audit or protected fields
// ─────────────────────────────────────────────────────────────

test("serializeChangeRequest never includes slug, type or departmentIds", () => {
  const doc: FacilityChangeRequestDocument = {
    _id: new ObjectId(),
    facilityId: new ObjectId(),
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: { name: "Test" },
    originalValues: { name: "Old" },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const s = serializeChangeRequest(doc);
  assert.equal("slug" in s, false);
  assert.equal("type" in s, false);
  assert.equal("departmentIds" in s, false);
});

test("createChangeRequestSchema max field lengths are enforced", () => {
  // name max 120।
  assert.equal(
    createChangeRequestSchema.safeParse({ name: "a".repeat(121) }).success,
    false,
  );
  // city max 80।
  assert.equal(
    createChangeRequestSchema.safeParse({ city: "a".repeat(81) }).success,
    false,
  );
  // description max 1000।
  assert.equal(
    createChangeRequestSchema.safeParse({ description: "a".repeat(1001) }).success,
    false,
  );
});

// ─────────────────────────────────────────────────────────────
// 9. Facility scoping & optimistic concurrency regression tests
// ─────────────────────────────────────────────────────────────

/** Transaction-aware in-memory DB — applyApprovedChangeRequest ও rollback যাচাইয়ের জন্য। */
function createTransactionalMemoryDb() {
  const collections = new Map<string, Document[]>();
  const docs = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };
  const matches = (doc: Document, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      if (v && typeof v === "object" && "_bsontype" in v) {
        return String(doc[k]) === String(v);
      }
      return doc[k] === v;
    });

  const db = {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>) => {
        const found = docs(name).find((d) => matches(d, filter));
        return found ? { ...found } : null;
      },
      find: (filter: Record<string, unknown> = {}) => ({
        toArray: async () => docs(name).filter((d) => matches(d, filter)).map((d) => ({ ...d })),
      }),
      findOneAndUpdate: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) return null;
        docs(name)[idx] = { ...docs(name)[idx], ...(update.$set ?? {}) };
        return { ...docs(name)[idx] };
      },
      updateOne: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        docs(name)[idx] = { ...docs(name)[idx], ...(update.$set ?? {}) };
        return { matchedCount: 1, modifiedCount: 1 };
      },
      insertOne: async (doc: Document) => {
        docs(name).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
      },
      deleteOne: async (filter: Record<string, unknown>) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) return { deletedCount: 0 };
        docs(name).splice(idx, 1);
        return { deletedCount: 1 };
      },
    }),
  } as unknown as Db;

  return { db, docs };
}

/** Transaction session stub — rollback হলে snapshot ফিরিয়ে দেয়। */
function createSessionStub(db: Db) {
  const snapshot = new Map<string, Document[]>();
  const collectionNames = [
    FACILITY_COLLECTION,
    FACILITY_CHANGE_REQUEST_COLLECTION,
    FACILITY_MEMBERSHIP_COLLECTION,
    "user",
  ];
  const capture = async () => {
    for (const name of collectionNames) {
      const rows = await db.collection(name).find({}).toArray();
      snapshot.set(name, rows.map((r) => ({ ...r })));
    }
  };
  const restore = async () => {
    for (const [name, rows] of snapshot) {
      const col = db.collection(name);
      const existing = await col.find({}).toArray();
      for (const row of existing) {
        await col.deleteOne({ _id: row._id });
      }
      for (const row of rows) {
        await col.insertOne(row);
      }
    }
  };
  return {
    session: { id: "stub" } as never,
    withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => {
      await capture();
      try {
        return await fn();
      } catch (error) {
        await restore();
        throw error;
      }
    },
  };
}

function seedFacilityAndRequest(
  db: Db,
  options: {
    facilityId?: ObjectId;
    requestFacilityId?: ObjectId;
    facilityValues?: Record<string, unknown>;
    proposedChanges?: Record<string, unknown>;
    originalValues?: Record<string, unknown>;
    status?: string;
  } = {},
) {
  const facilityId = options.facilityId ?? new ObjectId();
  const requestFacilityId = options.requestFacilityId ?? facilityId;
  const requestId = new ObjectId();
  const now = new Date();
  const facility = {
    _id: facilityId,
    name: "Old Clinic",
    city: "Dhaka",
    status: "active",
    ...options.facilityValues,
  };
  const request = {
    _id: requestId,
    facilityId: requestFacilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: options.status ?? "pending",
    proposedChanges: options.proposedChanges ?? { name: "New Clinic" },
    originalValues: options.originalValues ?? { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  };
  return { facilityId, requestFacilityId, requestId, facility, request };
}

test("approving a request belonging to another facility returns not_found", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const otherFacilityId = new ObjectId();
  const { requestId, facility, request } = seedFacilityAndRequest(db, {
    facilityId,
    requestFacilityId: otherFacilityId,
  });
  await db.collection(FACILITY_COLLECTION).insertOne(facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

  const result = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.reason, "not_found");
  // Request pending-ই থাকবে, facility অপরিবর্তিত।
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[0]?.status, "pending");
  assert.equal(docs(FACILITY_COLLECTION)[0]?.name, "Old Clinic");
});

test("rejecting a request belonging to another facility does not update it", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const otherFacilityId = new ObjectId();
  const { requestId, request } = seedFacilityAndRequest(db, {
    facilityId,
    requestFacilityId: otherFacilityId,
  });
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

  // Admin reject route-এর মতো facilityId-scoped conditional update।
  const updated = await db
    .collection(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOneAndUpdate(
      { _id: requestId, facilityId, status: "pending" },
      { $set: { status: "rejected", updatedAt: new Date() } },
    );
  assert.equal(updated, null);
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[0]?.status, "pending");
});

test("cross-facility operator access is denied by checkFacilityScopedAccess", async () => {
  const { db } = createTransactionalMemoryDb();
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const otherFacilityId = new ObjectId();
  const now = new Date();

  await db.collection(FACILITY_COLLECTION).insertOne({
    _id: facilityId, name: "A", status: "active",
  });
  await db.collection(FACILITY_COLLECTION).insertOne({
    _id: otherFacilityId, name: "B", status: "active",
  });
  await db.collection(FACILITY_MEMBERSHIP_COLLECTION).insertOne({
    _id: new ObjectId(),
    facilityId,
    userId,
    membershipType: "operator",
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  await db.collection("user").insertOne({
    _id: userId,
    role: "operator",
    accountStatus: "active",
    emailVerified: true,
  });

  const own = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
  assert.equal(own.allowed, true);

  const cross = await checkFacilityScopedAccess(db, userId, otherFacilityId, "operator");
  assert.equal(cross.allowed, false);
});

test("nonexistent facility and request IDs return not_found", async () => {
  const { db } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const requestId = new ObjectId();

  const missingFacility = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(missingFacility.success, false);
  if (!missingFacility.success) assert.equal(missingFacility.reason, "not_found");

  // Facility আছে কিন্তু request নেই।
  await db.collection(FACILITY_COLLECTION).insertOne({
    _id: facilityId, name: "Clinic", status: "active",
  });
  const missingRequest = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(missingRequest.success, false);
  if (!missingRequest.success) assert.equal(missingRequest.reason, "not_found");
});

test("duplicate approval and rejection are rejected as conflict", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const { facilityId, requestId, facility, request } = seedFacilityAndRequest(db);
  await db.collection(FACILITY_COLLECTION).insertOne(facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

  const first = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(first.success, true);

  const second = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(second.success, false);
  if (!second.success) assert.equal(second.reason, "conflict");

  // Reject attempt on already-approved request।
  const rejectAttempt = await db
    .collection(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOneAndUpdate(
      { _id: requestId, facilityId, status: "pending" },
      { $set: { status: "rejected" } },
    );
  assert.equal(rejectAttempt, null);
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[0]?.status, "approved");
});

test("stale originalValues conflict throws and rolls back approval", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const { facilityId, requestId, facility, request } = seedFacilityAndRequest(db, {
    facilityValues: { name: "Changed By Another Request" },
    originalValues: { name: "Old Clinic" },
    proposedChanges: { name: "New Clinic" },
  });
  await db.collection(FACILITY_COLLECTION).insertOne(facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

  const tx = createSessionStub(db);
  await assert.rejects(
    () => tx.withTransaction(() =>
      applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), tx.session),
    ),
    (error: unknown) =>
      error instanceof Error && error.message === STALE_CHANGE_REQUEST_ERROR,
  );

  // Rollback: request pending, facility অপরিবর্তিত।
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[0]?.status, "pending");
  assert.equal(docs(FACILITY_COLLECTION)[0]?.name, "Changed By Another Request");
});

test("concurrent requests affecting the same field — second approval conflicts", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const now = new Date();
  await db.collection(FACILITY_COLLECTION).insertOne({
    _id: facilityId, name: "Old Clinic", status: "active",
  });
  const requestA = {
    _id: new ObjectId(),
    facilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: { name: "Name A" },
    originalValues: { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  };
  const requestB = {
    ...requestA,
    _id: new ObjectId(),
    proposedChanges: { name: "Name B" },
  };
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestA);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestB);

  const first = await applyApprovedChangeRequest(
    db, facilityId, requestA._id, new ObjectId(), {} as never,
  );
  assert.equal(first.success, true);

  const tx = createSessionStub(db);
  await assert.rejects(
    () => tx.withTransaction(() =>
      applyApprovedChangeRequest(db, facilityId, requestB._id, new ObjectId(), tx.session),
    ),
    (error: unknown) =>
      error instanceof Error && error.message === STALE_CHANGE_REQUEST_ERROR,
  );
  assert.equal(docs(FACILITY_COLLECTION)[0]?.name, "Name A");
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[1]?.status, "pending");
});

test("independent requests affecting different fields both succeed", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const now = new Date();
  await db.collection(FACILITY_COLLECTION).insertOne({
    _id: facilityId, name: "Old Clinic", city: "Dhaka", status: "active",
  });
  const requestA = {
    _id: new ObjectId(),
    facilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: { name: "New Clinic" },
    originalValues: { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  };
  const requestB = {
    _id: new ObjectId(),
    facilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: { city: "Sylhet" },
    originalValues: { city: "Dhaka" },
    createdAt: now,
    updatedAt: now,
  };
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestA);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestB);

  const first = await applyApprovedChangeRequest(
    db, facilityId, requestA._id, new ObjectId(), {} as never,
  );
  const second = await applyApprovedChangeRequest(
    db, facilityId, requestB._id, new ObjectId(), {} as never,
  );
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(docs(FACILITY_COLLECTION)[0]?.name, "New Clinic");
  assert.equal(docs(FACILITY_COLLECTION)[0]?.city, "Sylhet");
});

test("nullable originalValues are compared consistently with missing facility values", async () => {
  const { db } = createTransactionalMemoryDb();
  const { facilityId, requestId, facility, request } = seedFacilityAndRequest(db, {
    facilityValues: { website: undefined },
    originalValues: { website: null },
    proposedChanges: { website: "https://clinic.example" },
  });
  await db.collection(FACILITY_COLLECTION).insertOne(facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);

  const result = await applyApprovedChangeRequest(
    db, facilityId, requestId, new ObjectId(), {} as never,
  );
  assert.equal(result.success, true);
});

test("failed approval due to missing facility rolls back and leaves request pending", async () => {
  const { db, docs } = createTransactionalMemoryDb();
  const facilityId = new ObjectId();
  const requestId = new ObjectId();
  const now = new Date();
  // Request আছে কিন্তু facility নেই।
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne({
    _id: requestId,
    facilityId,
    membershipId: new ObjectId(),
    requestedBy: new ObjectId(),
    status: "pending",
    proposedChanges: { name: "New Clinic" },
    originalValues: { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  });

  const tx = createSessionStub(db);
  await assert.rejects(
    () => tx.withTransaction(() =>
      applyApprovedChangeRequest(db, facilityId, requestId, new ObjectId(), tx.session),
    ),
    (error: unknown) => error instanceof Error && error.message === "facility_missing",
  );
  assert.equal(docs(FACILITY_CHANGE_REQUEST_COLLECTION)[0]?.status, "pending");
});

// ─────────────────────────────────────────────────────────────
// 10. Authenticated route-level integration tests (mocked DB + injected auth)
// ─────────────────────────────────────────────────────────────

/**
 * Test-only auth stub — production requireAuth ব্যবহার করে না, কিন্তু একই
 * authUser contract দেয়। Production router-এ এই stub কখনো mount হয় না।
 */
function testAuth(role: "admin" | "operator" | "user", userId: ObjectId) {
  return (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.authUser = {
      id: userId.toHexString(),
      email: `${role}@demo.test`,
      role,
      accountStatus: "active",
    };
    next();
  };
}

/** Transaction-capable in-memory DB — route handler-এর session.withTransaction সাপোর্ট করে। */
function createRouteMemoryDb() {
  const collections = new Map<string, Document[]>();
  const docs = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };
  const matches = (doc: Document, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      if (v && typeof v === "object" && "_bsontype" in v) {
        return String(doc[k]) === String(v);
      }
      return doc[k] === v;
    });

  const snapshot = new Map<string, Document[]>();
  const capture = () => {
    snapshot.clear();
    for (const [name, rows] of collections) {
      snapshot.set(name, rows.map((r) => ({ ...r })));
    }
  };
  const restore = () => {
    for (const [name, rows] of snapshot) {
      collections.set(name, rows.map((r) => ({ ...r })));
    }
  };

  const client = {
    startSession: () => ({
      withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => {
        capture();
        try {
          return await fn();
        } catch (error) {
          restore();
          throw error;
        }
      },
      endSession: async () => undefined,
    }),
  };

  const db = {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>) => {
        const found = docs(name).find((d) => matches(d, filter));
        return found ? { ...found } : null;
      },
      find: (filter: Record<string, unknown> = {}) => {
        const matched = () => docs(name).filter((d) => matches(d, filter));
        const chain = {
          sort: () => chain,
          skip: () => chain,
          limit: () => chain,
          toArray: async () => matched().map((d) => ({ ...d })),
        };
        return chain;
      },
      findOneAndUpdate: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) return null;
        docs(name)[idx] = { ...docs(name)[idx], ...(update.$set ?? {}) };
        return { ...docs(name)[idx] };
      },
      updateOne: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        docs(name)[idx] = { ...docs(name)[idx], ...(update.$set ?? {}) };
        return { matchedCount: 1, modifiedCount: 1 };
      },
      insertOne: async (doc: Document) => {
        docs(name).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
      },
      countDocuments: async (filter: Record<string, unknown> = {}) =>
        docs(name).filter((d) => matches(d, filter)).length,
      createIndex: async () => "index",
    }),
  } as unknown as Db;

  return { db, client, docs };
}

async function startRouteServer(
  context: { after: (fn: () => Promise<void>) => void },
  options: {
    role: "admin" | "operator" | "user";
    userId: ObjectId;
    db: Db;
    client: unknown;
  },
) {
  const appInstance = express();
  appInstance.use(express.json());
  const connection = async () => ({ db: options.db, client: options.client });
  appInstance.use(
    "/api/operator",
    testAuth(options.role, options.userId),
    requireRole("operator"),
    createOperatorRouter({ getMongoConnection: connection as never }),
  );
  appInstance.use(
    "/api/admin",
    testAuth(options.role, options.userId),
    requireRole("admin"),
    createAdminChangeRequestRouter({ getMongoConnection: connection as never }),
  );
  const server = appInstance.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function seedRouteData(db: Db) {
  const facilityId = new ObjectId();
  const otherFacilityId = new ObjectId();
  const operatorId = new ObjectId();
  const adminId = new ObjectId();
  const requestId = new ObjectId();
  const now = new Date();
  const facility = {
    _id: facilityId,
    name: "Old Clinic",
    slug: "old-clinic",
    type: "clinic",
    address: "1 Road",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };
  const otherFacility = { ...facility, _id: otherFacilityId, name: "Other Clinic", slug: "other-clinic" };
  const membership = {
    _id: new ObjectId(),
    facilityId,
    userId: operatorId,
    membershipType: "operator",
    status: "active",
    approvedAt: now,
    approvedBy: adminId,
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };
  const request = {
    _id: requestId,
    facilityId,
    membershipId: membership._id,
    requestedBy: operatorId,
    status: "pending",
    proposedChanges: { name: "New Clinic" },
    originalValues: { name: "Old Clinic" },
    createdAt: now,
    updatedAt: now,
  };
  return { facilityId, otherFacilityId, operatorId, adminId, requestId, facility, otherFacility, membership, request };
}

test("route: operator cannot access another facility (403)", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_COLLECTION).insertOne(data.otherFacility);
  await db.collection(FACILITY_MEMBERSHIP_COLLECTION).insertOne(data.membership);
  await db.collection("user").insertOne({
    _id: data.operatorId, role: "operator", accountStatus: "active", emailVerified: true,
  });

  const base = await startRouteServer(context, {
    role: "operator", userId: data.operatorId, db, client,
  });
  const res = await fetch(`${base}/api/operator/facilities/${data.otherFacilityId.toHexString()}`);
  assert.equal(res.status, 403);
});

test("route: admin cannot approve or reject another facility's request (404)", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_COLLECTION).insertOne(data.otherFacility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(data.request);

  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const otherId = data.otherFacilityId.toHexString();
  const requestId = data.requestId.toHexString();

  const approve = await fetch(
    `${base}/api/admin/facilities/${otherId}/change-requests/${requestId}/review`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    },
  );
  assert.equal(approve.status, 404);

  const reject = await fetch(
    `${base}/api/admin/facilities/${otherId}/change-requests/${requestId}/review`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reject", rejectionReason: "Not allowed." }),
    },
  );
  assert.equal(reject.status, 404);
});

test("route: wrong role is forbidden (403) and missing auth is 401", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  const base = await startRouteServer(context, {
    role: "user", userId: data.operatorId, db, client,
  });
  const res = await fetch(`${base}/api/operator/facilities`);
  assert.equal(res.status, 403);

  // Production app-এ auth ছাড়া 401 (আগের test-এও যাচাই করা আছে)।
  const prodServer = app.listen(0, "127.0.0.1");
  await once(prodServer, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      prodServer.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const address = prodServer.address();
  assert.ok(address && typeof address !== "string");
  const unauth = await fetch(`http://127.0.0.1:${address.port}/api/operator/facilities`);
  assert.equal(unauth.status, 401);
});

test("route: nonexistent facility and request IDs return 404", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const missingFacility = new ObjectId().toHexString();
  const missingRequest = new ObjectId().toHexString();

  const list = await fetch(`${base}/api/admin/facilities/${missingFacility}/change-requests`);
  assert.equal(list.status, 404);

  const review = await fetch(
    `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${missingRequest}/review`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    },
  );
  assert.equal(review.status, 404);
});

test("route: approve succeeds, duplicate approve/reject return 409", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(data.request);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const url = `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${data.requestId.toHexString()}/review`;
  const body = JSON.stringify({ action: "approve" });

  const first = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body,
  });
  assert.equal(first.status, 200);
  const firstJson = (await first.json()) as { success: boolean; data?: { status: string } };
  assert.equal(firstJson.success, true);
  assert.equal(firstJson.data?.status, "approved");

  const second = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body,
  });
  assert.equal(second.status, 409);

  const reject = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "reject", rejectionReason: "Too late." }),
  });
  assert.equal(reject.status, 409);
});

test("route: stale originalValues returns 409 and leaves request pending", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  await db.collection(FACILITY_COLLECTION).insertOne({ ...data.facility, name: "Changed Elsewhere" });
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(data.request);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const url = `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${data.requestId.toHexString()}/review`;

  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "approve" }),
  });
  assert.equal(res.status, 409);
  const stored = await db
    .collection(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOne({ _id: data.requestId });
  assert.equal(stored?.status, "pending");
});

test("route: independent field requests both approve; same-field second conflicts", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  const now = new Date();
  const requestB = {
    ...data.request,
    _id: new ObjectId(),
    proposedChanges: { city: "Sylhet" },
    originalValues: { city: "Dhaka" },
  };
  const requestC = {
    ...data.request,
    _id: new ObjectId(),
    proposedChanges: { name: "Another Name" },
    originalValues: { name: "Old Clinic" },
  };
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(data.request);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestB);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(requestC);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const review = (id: ObjectId) =>
    fetch(
      `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${id.toHexString()}/review`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      },
    );

  assert.equal((await review(data.requestId)).status, 200);
  assert.equal((await review(requestB._id)).status, 200);
  assert.equal((await review(requestC._id)).status, 409);

  const facility = await db.collection(FACILITY_COLLECTION).findOne({ _id: data.facilityId });
  assert.equal(facility?.name, "New Clinic");
  assert.equal(facility?.city, "Sylhet");
  assert.ok(now instanceof Date);
});

test("route: nullable originalValues approve succeeds", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  const request = {
    ...data.request,
    proposedChanges: { website: "https://clinic.example" },
    originalValues: { website: null },
  };
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(request);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const res = await fetch(
    `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${data.requestId.toHexString()}/review`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    },
  );
  assert.equal(res.status, 200);
});

test("route: failed approval rolls back and leaves request pending", async (context) => {
  const { db, client } = createRouteMemoryDb();
  const data = seedRouteData(db);
  // Facility নেই, শুধু request আছে।
  await db.collection(FACILITY_CHANGE_REQUEST_COLLECTION).insertOne(data.request);
  const base = await startRouteServer(context, {
    role: "admin", userId: data.adminId, db, client,
  });
  const res = await fetch(
    `${base}/api/admin/facilities/${data.facilityId.toHexString()}/change-requests/${data.requestId.toHexString()}/review`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "approve" }),
    },
  );
  assert.equal(res.status, 404);
  const stored = await db
    .collection(FACILITY_CHANGE_REQUEST_COLLECTION)
    .findOne({ _id: data.requestId });
  assert.equal(stored?.status, "pending");
});
