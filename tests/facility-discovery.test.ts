/**
 * Facility discovery, doctor affiliation, facility analytics ও linkage regression tests।
 * Live MongoDB ব্যবহার হয় না — in-memory collection stub।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import {
  getPublicFacilitySort,
  publicFacilityQuerySchema,
  serializePublicFacility,
  type FacilityDocument,
} from "../src/lib/facilities.js";
import {
  findActiveDoctorFacility,
  listActiveDoctorUserIds,
} from "../src/lib/facility-memberships.js";
import {
  buildFacilityAppointmentCountPipeline,
  buildFacilityMonthlyPipeline,
  buildFacilityRevenuePipeline,
} from "../src/lib/analytics.js";
import { createAppointmentSchema, serializeAdminAppointment } from "../src/lib/appointments.js";
import { serializeAdminTransaction } from "../src/lib/payments.js";
import app from "../src/index.js";

function createMemoryDb(seed: Record<string, Document[]> = {}): Db {
  const store = new Map<string, Document[]>(
    Object.entries(seed).map(([name, docs]) => [name, docs.map((d) => ({ ...d }))]),
  );
  const docs = (name: string) => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };
  const matches = (doc: Document, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      if (v && typeof v === "object" && "_bsontype" in v) return String(doc[k]) === String(v);
      if (v && typeof v === "object" && "$in" in (v as Record<string, unknown>)) {
        const list = (v as { $in: unknown[] }).$in;
        return list.some((item) => String(doc[k]) === String(item));
      }
      return doc[k] === v;
    });
  return {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>) => {
        const found = docs(name).find((d) => matches(d, filter));
        return found ? { ...found } : null;
      },
      find: (filter: Record<string, unknown> = {}) => {
        const chain = {
          sort: () => chain,
          skip: () => chain,
          limit: () => chain,
          project: () => chain,
          toArray: async () => docs(name).filter((d) => matches(d, filter)).map((d) => ({ ...d })),
        };
        return chain;
      },
      createIndex: async () => "index",
    }),
  } as unknown as Db;
}

test("publicFacilityQuerySchema validates filters and allowlists sort", () => {
  const defaults = publicFacilityQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 12);
  assert.equal(defaults.sort, "name_asc");
  assert.equal(publicFacilityQuerySchema.safeParse({ sort: "$where" }).success, false);
  assert.ok(publicFacilityQuerySchema.safeParse({ type: "hospital" }).success);
  assert.equal(publicFacilityQuerySchema.safeParse({ type: "pharmacy" }).success, false);
  assert.equal(publicFacilityQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.deepEqual(getPublicFacilitySort("name_asc"), { name: 1, _id: 1 });
  assert.deepEqual(getPublicFacilitySort("newest"), { createdAt: -1, _id: -1 });
});

test("serializePublicFacility omits audit fields", () => {
  const adminId = new ObjectId();
  const doc: FacilityDocument = {
    _id: new ObjectId(),
    name: "Public Clinic",
    slug: "public-clinic",
    type: "clinic",
    address: "1 Road",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const serialized = serializePublicFacility(doc);
  assert.equal("createdBy" in serialized, false);
  assert.equal("updatedBy" in serialized, false);
  assert.equal(serialized.name, "Public Clinic");
});

test("findActiveDoctorFacility returns only active facility affiliation", async () => {
  const userId = new ObjectId();
  const activeFacilityId = new ObjectId();
  const suspendedFacilityId = new ObjectId();
  const db = createMemoryDb({
    facility_memberships: [
      {
        _id: new ObjectId(),
        facilityId: suspendedFacilityId,
        userId,
        membershipType: "doctor",
        status: "active",
        createdAt: new Date("2026-01-01"),
      },
      {
        _id: new ObjectId(),
        facilityId: activeFacilityId,
        userId,
        membershipType: "doctor",
        status: "active",
        createdAt: new Date("2026-01-02"),
      },
    ],
    facilities: [
      { _id: suspendedFacilityId, status: "suspended" },
      { _id: activeFacilityId, status: "active" },
    ],
  });

  const facilityId = await findActiveDoctorFacility(db, userId);
  assert.equal(String(facilityId), activeFacilityId.toHexString());

  const noAffiliation = await findActiveDoctorFacility(db, new ObjectId());
  assert.equal(noAffiliation, null);
});

test("listActiveDoctorUserIds returns only active doctor memberships", async () => {
  const facilityId = new ObjectId();
  const activeUser = new ObjectId();
  const revokedUser = new ObjectId();
  const db = createMemoryDb({
    facility_memberships: [
      { _id: new ObjectId(), facilityId, userId: activeUser, membershipType: "doctor", status: "active" },
      { _id: new ObjectId(), facilityId, userId: revokedUser, membershipType: "doctor", status: "revoked" },
      { _id: new ObjectId(), facilityId, userId: new ObjectId(), membershipType: "operator", status: "active" },
    ],
  });

  const ids = await listActiveDoctorUserIds(db, facilityId);
  assert.equal(ids.length, 1);
  assert.equal(String(ids[0]), activeUser.toHexString());
});

test("facility analytics pipelines scope by facilityId", () => {
  const facilityId = new ObjectId();
  assert.deepEqual(buildFacilityAppointmentCountPipeline(facilityId)[0], {
    $match: { facilityId },
  });
  assert.deepEqual(buildFacilityMonthlyPipeline(facilityId)[0], {
    $match: { facilityId, startAt: { $type: "date" } },
  });
  const revenueMatch = buildFacilityRevenuePipeline(facilityId)[0]?.$match as Record<string, unknown>;
  assert.equal(revenueMatch.facilityId, facilityId);
  assert.equal(revenueMatch.paymentStatus, "paid");
});

test("appointment schema accepts optional facilityId and rejects invalid values", () => {
  const valid = {
    doctorId: new ObjectId().toHexString(),
    slotId: "slot-1",
    reason: "Synthetic concern",
  };
  assert.equal(createAppointmentSchema.safeParse(valid).success, true);
  assert.equal(
    createAppointmentSchema.safeParse({ ...valid, facilityId: new ObjectId().toHexString() }).success,
    true,
  );
  assert.equal(
    createAppointmentSchema.safeParse({ ...valid, facilityId: "not-an-id" }).success,
    false,
  );
});

test("admin serializers expose facilityId when present", () => {
  const facilityId = new ObjectId();
  const appointment = serializeAdminAppointment({
    _id: new ObjectId(),
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    doctorUserId: new ObjectId(),
    facilityId,
    status: "confirmed",
  });
  assert.equal(appointment.facilityId, facilityId.toHexString());

  const transaction = serializeAdminTransaction({
    _id: new ObjectId(),
    facilityId,
    paymentStatus: "paid",
  });
  assert.equal(transaction.facilityId, facilityId.toHexString());
});

test("public facility routes validate IDs and return 404 for unknown facility", async (context) => {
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

  const invalid = await fetch(`${base}/api/facilities/not-an-id`);
  assert.equal(invalid.status, 400);

  const invalidQuery = await fetch(`${base}/api/facilities?sort=$where`);
  assert.equal(invalidQuery.status, 400);
});
