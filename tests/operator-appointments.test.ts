/**
 * Phase 14B — Operator facility-scoped appointment read APIs.
 * In-memory DB দিয়ে authorization, facility isolation ও IDOR প্রতিরোধ যাচাই।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import type { Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import { requireRole } from "../src/middleware/role.middleware.js";
import { createOperatorRouter } from "../src/routes/operator.routes.js";
import { FACILITY_COLLECTION } from "../src/lib/facilities.js";
import { FACILITY_MEMBERSHIP_COLLECTION } from "../src/lib/facility-memberships.js";
import { APPOINTMENT_COLLECTION } from "../src/lib/appointments.js";
import { PAYMENT_COLLECTION } from "../src/lib/payments.js";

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

/** Operator appointment query-র $in/$regex/$or/$gte/$lte সাপোর্টসহ in-memory DB। */
function createMemoryDb() {
  const collections = new Map<string, Document[]>();
  const docs = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };

  const matchValue = (actual: unknown, expected: unknown): boolean => {
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const ops = expected as Record<string, unknown>;
      if ("$in" in ops) {
        const list = ops.$in as unknown[];
        return list.some((item) => String(item) === String(actual));
      }
      if ("$regex" in ops) {
        const pattern = new RegExp(String(ops.$regex), String(ops.$options ?? ""));
        return typeof actual === "string" && pattern.test(actual);
      }
      if ("$gte" in ops || "$lte" in ops) {
        const value = String(actual);
        if ("$gte" in ops && value < String(ops.$gte)) return false;
        if ("$lte" in ops && value > String(ops.$lte)) return false;
        return true;
      }
      if ("_bsontype" in ops) return String(actual) === String(expected);
    }
    return actual === expected;
  };

  const matches = (doc: Document, filter: Record<string, unknown>): boolean =>
    Object.entries(filter).every(([key, value]) => {
      if (key === "$or") {
        const clauses = value as Array<Record<string, unknown>>;
        return clauses.some((clause) => matches(doc, clause));
      }
      return matchValue(doc[key], value);
    });

  const project = (doc: Document, projection?: Record<string, number>) => {
    if (!projection) return { ...doc };
    // MongoDB-র মতো _id default-এ include থাকে।
    const result: Document = { _id: doc._id };
    for (const [key, include] of Object.entries(projection)) {
      if (include) result[key] = doc[key];
    }
    return result;
  };

  const db = {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>, options?: { projection?: Record<string, number> }) => {
        const found = docs(name).find((doc) => matches(doc, filter));
        return found ? project(found, options?.projection) : null;
      },
      find: (filter: Record<string, unknown> = {}, options?: { projection?: Record<string, number> }) => {
        let rows = docs(name).filter((doc) => matches(doc, filter));
        const chain = {
          sort: () => chain,
          skip: (count: number) => {
            rows = rows.slice(count);
            return chain;
          },
          limit: (count: number) => {
            rows = rows.slice(0, count);
            return chain;
          },
          project: () => chain,
          toArray: async () => rows.map((doc) => project(doc, options?.projection)),
        };
        return chain;
      },
      countDocuments: async (filter: Record<string, unknown> = {}) =>
        docs(name).filter((doc) => matches(doc, filter)).length,
      insertOne: async (doc: Document) => {
        docs(name).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
      },
      createIndex: async () => "index",
    }),
  } as unknown as Db;

  return { db, docs };
}

async function startServer(
  context: { after: (fn: () => Promise<void>) => void },
  options: { role: "admin" | "operator" | "user"; userId: ObjectId; db: Db },
) {
  const appInstance = express();
  appInstance.use(express.json());
  const connection = async () => ({ db: options.db, client: {} });
  appInstance.use(
    "/api/operator",
    testAuth(options.role, options.userId),
    requireRole("operator"),
    createOperatorRouter({ getMongoConnection: connection as never }),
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

function seed() {
  const facilityId = new ObjectId();
  const otherFacilityId = new ObjectId();
  const operatorId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date();

  const facility = {
    _id: facilityId,
    name: "United Hospital",
    slug: "united-hospital",
    type: "hospital",
    address: "1 Road",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };
  const otherFacility = {
    ...facility,
    _id: otherFacilityId,
    name: "Other Hospital",
    slug: "other-hospital",
  };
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
  const operatorUser = {
    _id: operatorId,
    role: "operator",
    accountStatus: "active",
    emailVerified: true,
  };

  const appointment = {
    _id: new ObjectId(),
    bookingReference: "APT-2026-0001",
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    doctorUserId: new ObjectId(),
    slotId: "slot-1",
    facilityId,
    localDate: "2026-12-23",
    start: "17:30",
    end: "18:00",
    startAt: new Date("2026-12-23T11:30:00.000Z"),
    endAt: new Date("2026-12-23T12:00:00.000Z"),
    doctorName: "Dr. Farhana Rahman",
    clinic: "United Hospital",
    fee: 1500,
    mode: "in_person",
    status: "confirmed",
    attendance: "pending",
    reason: "Follow-up",
    holdExpiresAt: null,
    cancelledAt: null,
    cancellationReason: null,
    rescheduleCount: 0,
    lifecycleVersion: 0,
    createdAt: now,
    updatedAt: now,
  };
  const otherAppointment = {
    ...appointment,
    _id: new ObjectId(),
    bookingReference: "APT-2026-0002",
    facilityId: otherFacilityId,
    doctorName: "Dr. Other",
  };
  const payment = {
    _id: new ObjectId(),
    appointmentId: appointment._id,
    patientId: appointment.patientId,
    doctorId: appointment.doctorId,
    paymentStatus: "paid",
    amount: 1500,
    currency: "BDT",
  };

  return {
    facilityId,
    otherFacilityId,
    operatorId,
    adminId,
    facility,
    otherFacility,
    membership,
    operatorUser,
    appointment,
    otherAppointment,
    payment,
  };
}

async function seedDb(db: Db) {
  const data = seed();
  await db.collection(FACILITY_COLLECTION).insertOne(data.facility);
  await db.collection(FACILITY_COLLECTION).insertOne(data.otherFacility);
  await db.collection(FACILITY_MEMBERSHIP_COLLECTION).insertOne(data.membership);
  await db.collection("user").insertOne(data.operatorUser);
  await db.collection(APPOINTMENT_COLLECTION).insertOne(data.appointment);
  await db.collection(APPOINTMENT_COLLECTION).insertOne(data.otherAppointment);
  await db.collection(PAYMENT_COLLECTION).insertOne(data.payment);
  return data;
}

test("operator appointments: unauthenticated request is rejected (401)", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const appInstance = express();
  const connection = async () => ({ db, client: {} });
  appInstance.use(
    "/api/operator",
    requireRole("operator"),
    createOperatorRouter({ getMongoConnection: connection as never }),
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
  const res = await fetch(
    `http://127.0.0.1:${address.port}/api/operator/facilities/${data.facilityId.toHexString()}/appointments`,
  );
  assert.equal(res.status, 401);
});

test("operator appointments: wrong role is rejected (403)", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "user", userId: data.operatorId, db });
  const res = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments`,
  );
  assert.equal(res.status, 403);
});

test("operator appointments: unassigned facility is rejected (403)", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });
  const res = await fetch(
    `${base}/api/operator/facilities/${data.otherFacilityId.toHexString()}/appointments`,
  );
  assert.equal(res.status, 403);
});

test("operator appointments: authorized list returns only facility appointments with payment status", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });
  const res = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments`,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    success: boolean;
    data: Array<Record<string, unknown>>;
    total: number;
  };
  assert.equal(body.success, true);
  assert.equal(body.total, 1);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].bookingReference, "APT-2026-0001");
  assert.equal(body.data[0].paymentStatus, "paid");
  // Clinical/private fields কখনোই expose হয় না।
  assert.equal("lifecycleVersion" in body.data[0], false);
  assert.equal("prescriptions" in body.data[0], false);
  assert.equal("notes" in body.data[0], false);
});

test("operator appointments: cross-facility appointment detail is rejected (404)", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });
  const res = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments/${data.otherAppointment._id.toHexString()}`,
  );
  assert.equal(res.status, 404);
});

test("operator appointments: authorized detail returns appointment", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });
  const res = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments/${data.appointment._id.toHexString()}`,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { success: boolean; data: Record<string, unknown> };
  assert.equal(body.success, true);
  assert.equal(body.data.bookingReference, "APT-2026-0001");
  assert.equal(body.data.paymentStatus, "paid");
  assert.equal(body.data.status, "confirmed");
});

test("operator appointments: status filter and search are applied", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });

  const filtered = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments?status=completed`,
  );
  assert.equal(filtered.status, 200);
  const filteredBody = (await filtered.json()) as { total: number };
  assert.equal(filteredBody.total, 0);

  const searched = await fetch(
    `${base}/api/operator/facilities/${data.facilityId.toHexString()}/appointments?search=APT-2026-0001`,
  );
  assert.equal(searched.status, 200);
  const searchedBody = (await searched.json()) as { total: number };
  assert.equal(searchedBody.total, 1);
});

test("operator appointments: invalid identifier is rejected (400)", async (context) => {
  const { db } = createMemoryDb();
  const data = await seedDb(db);
  const base = await startServer(context, { role: "operator", userId: data.operatorId, db });
  const res = await fetch(`${base}/api/operator/facilities/not-an-id/appointments`);
  assert.equal(res.status, 400);
});
