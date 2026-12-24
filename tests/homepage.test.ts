/**
 * Phase 9C — Homepage configuration, public discovery ও admin management tests।
 * In-memory DB stub — live MongoDB ব্যবহার হয় না।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import type { Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import {
  emptyHomepageConfig,
  getHomepageConfig,
  getHomepageStatistics,
  getPublicHomepage,
  HOMEPAGE_CONFIG_COLLECTION,
  HOMEPAGE_CONFIG_ID,
  HOMEPAGE_LIMITS,
  homepageConfigUpdateSchema,
  listPublicSpecialties,
  listPublicTestimonials,
  serializeHomepageConfig,
  updateHomepageConfig,
  validateHomepageSelections,
} from "../src/lib/homepage.js";
import { DOCTOR_COLLECTION } from "../src/lib/doctor-verification.js";
import { FACILITY_COLLECTION } from "../src/lib/facilities.js";
import { APPOINTMENT_COLLECTION } from "../src/lib/appointments.js";
import { REVIEW_COLLECTION } from "../src/lib/reviews.js";
import { createHomepageRouter } from "../src/routes/homepage.routes.js";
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
          limit: () => chain,
          project: () => chain,
          toArray: async () => docs(name).filter((d) => matches(d, filter)).map((d) => ({ ...d })),
        };
        return chain;
      },
      findOneAndUpdate: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const idx = docs(name).findIndex((d) => matches(d, filter));
        if (idx === -1) {
          const inserted = { ...(update.$setOnInsert ?? {}), ...(update.$set ?? {}) };
          docs(name).push(inserted);
          return { ...inserted };
        }
        docs(name)[idx] = { ...docs(name)[idx], ...(update.$set ?? {}) };
        return { ...docs(name)[idx] };
      },
      countDocuments: async (filter: Record<string, unknown> = {}) =>
        docs(name).filter((d) => matches(d, filter)).length,
      aggregate: (pipeline: Document[]) => ({
        toArray: async () => {
          // Minimal aggregation support for the homepage pipelines ($lookup/$unwind/$addFields সহ)।
          let rows = docs(name).map((d) => ({ ...d }));
          const getPath = (row: Document, path: string): unknown =>
            path.split(".").reduce<unknown>((acc, key) => {
              if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
                return (acc as Record<string, unknown>)[key];
              }
              return undefined;
            }, row);
          const matchNested = (row: Document, filter: Record<string, unknown>): boolean =>
            Object.entries(filter).every(([k, v]) => {
              if (k === "$or" && Array.isArray(v)) {
                return v.some((clause) => matchNested(row, clause as Record<string, unknown>));
              }
              const actual = getPath(row, k);
              if (v && typeof v === "object" && "$in" in (v as Record<string, unknown>)) {
                const list = (v as { $in: unknown[] }).$in;
                return list.some((item) => String(actual) === String(item));
              }
              if (v && typeof v === "object" && "$exists" in (v as Record<string, unknown>)) {
                return (v as { $exists: boolean }).$exists ? actual !== undefined : actual === undefined;
              }
              if (v && typeof v === "object" && "$type" in (v as Record<string, unknown>)) {
                const type = (v as { $type: string }).$type;
                const typeOk = type === "string" ? typeof actual === "string" : true;
                const ne = (v as { $ne?: unknown }).$ne;
                return typeOk && (ne === undefined || actual !== ne);
              }
              if (v && typeof v === "object" && "_bsontype" in v) return String(actual) === String(v);
              return actual === v;
            });

          for (const stage of pipeline) {
            if (stage.$match) rows = rows.filter((d) => matchNested(d, stage.$match as Record<string, unknown>));
            if (stage.$count) return [{ total: rows.length }];
            if (stage.$lookup) {
              const lookup = stage.$lookup as { from: string; localField: string; foreignField: string; as: string };
              const foreign = docs(lookup.from);
              rows = rows.map((row) => ({
                ...row,
                [lookup.as]: foreign.filter((f) => String(f[lookup.foreignField]) === String(row[lookup.localField])),
              }));
            }
            if (stage.$unwind) {
              const field = String(stage.$unwind).replace(/^\$/, "");
              rows = rows.flatMap((row) => {
                const value = getPath(row, field);
                if (Array.isArray(value)) return value.map((item) => ({ ...row, [field]: item }));
                return value === undefined ? [] : [row];
              });
            }
            if (stage.$addFields) {
              const add = stage.$addFields as Record<string, unknown>;
              rows = rows.map((row) => {
                const out = { ...row };
                for (const [k, v] of Object.entries(add)) {
                  if (v && typeof v === "object" && "$size" in (v as Record<string, unknown>)) {
                    const arr = getPath(row, String((v as { $size: string }).$size).replace(/^\$/, ""));
                    out[k] = Array.isArray(arr) ? arr.length : 0;
                  } else if (v && typeof v === "object" && "$avg" in (v as Record<string, unknown>)) {
                    const arr = getPath(row, String((v as { $avg: string }).$avg).replace(/^\$/, ""));
                    out[k] = Array.isArray(arr) && arr.length > 0 ? 1 : null;
                  } else if (v && typeof v === "object" && "$cond" in (v as Record<string, unknown>)) {
                    out[k] = null;
                  } else {
                    out[k] = v;
                  }
                }
                return out;
              });
            }
            if (stage.$group) {
              const group = stage.$group as { _id: string; doctorCount?: { $sum: number } };
              const map = new Map<string, number>();
              for (const row of rows) {
                const key = String(row[group._id.replace("$", "")] ?? "");
                map.set(key, (map.get(key) ?? 0) + 1);
              }
              rows = [...map.entries()].map(([key, count]) => ({ _id: key, doctorCount: count }));
            }
            if (stage.$sort) {
              const [key, dir] = Object.entries(stage.$sort as Record<string, number>)[0] ?? [];
              if (key) rows.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * dir);
            }
            if (stage.$project) {
              const project = stage.$project as Record<string, unknown>;
              const entries = Object.entries(project);
              const isExclusion = entries.length > 0 && entries.every(([, v]) => v === 0);
              rows = rows.map((row) => {
                if (isExclusion) {
                  const out: Document = { ...row };
                  for (const [k] of entries) delete out[k];
                  return out;
                }
                const out: Document = {};
                for (const [k, v] of entries) {
                  if (v === 1) out[k] = row[k];
                  else if (typeof v === "string" && v.startsWith("$")) out[k] = row[v.slice(1)];
                  else if (v && typeof v === "object" && "$toString" in (v as Record<string, unknown>)) {
                    const field = String((v as { $toString: string }).$toString).replace(/^\$/, "");
                    out[k] = String(row[field] ?? "");
                  } else if (v && typeof v === "object" && "$ifNull" in (v as Record<string, unknown>)) {
                    const [field, fallback] = (v as { $ifNull: [string, unknown] }).$ifNull;
                    const value = row[String(field).replace(/^\$/, "")];
                    out[k] = value ?? fallback;
                  }
                }
                return out;
              });
            }
          }
          return rows;
        },
      }),
    }),
  } as unknown as Db;
}

function eligibleDoctor(id: ObjectId, userId: ObjectId, specialty = "Cardiology") {
  return {
    _id: id,
    userId,
    name: "Dr. Demo",
    specialty,
    clinic: "Demo Clinic",
    city: "Dhaka",
    qualifications: "MBBS",
    consultationFee: 800,
    verificationStatus: "approved",
    verifiedBadge: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function activeUser(id: ObjectId) {
  return { _id: id, role: "doctor", accountStatus: "active", emailVerified: true };
}

test("homepageConfigUpdateSchema validates limits, duplicates, and strict fields", () => {
  const id = () => new ObjectId().toHexString();
  assert.equal(homepageConfigUpdateSchema.safeParse({}).success, false);
  assert.equal(homepageConfigUpdateSchema.safeParse({ heroDoctorIds: [id()] }).success, true);
  assert.equal(
    homepageConfigUpdateSchema.safeParse({ heroDoctorIds: Array.from({ length: 6 }, id) }).success,
    false,
  );
  assert.equal(
    homepageConfigUpdateSchema.safeParse({ featuredSpecialistIds: Array.from({ length: 7 }, id) }).success,
    false,
  );
  assert.equal(
    homepageConfigUpdateSchema.safeParse({ featuredFacilityIds: Array.from({ length: 7 }, id) }).success,
    false,
  );
  const dup = id();
  assert.equal(homepageConfigUpdateSchema.safeParse({ heroDoctorIds: [dup, dup] }).success, false);
  assert.equal(homepageConfigUpdateSchema.safeParse({ heroDoctorIds: ["bad-id"] }).success, false);
  assert.equal(homepageConfigUpdateSchema.safeParse({ unknownField: [] }).success, false);
  assert.equal(HOMEPAGE_LIMITS.heroDoctors, 5);
  assert.equal(HOMEPAGE_LIMITS.featuredSpecialists, 6);
  assert.equal(HOMEPAGE_LIMITS.featuredFacilities, 6);
});

test("empty homepage configuration returns empty lists and zero statistics", async () => {
  const db = createMemoryDb();
  const config = await getHomepageConfig(db);
  assert.deepEqual(config.heroDoctorIds, []);
  assert.deepEqual(serializeHomepageConfig(emptyHomepageConfig()).heroDoctorIds, []);

  const stats = await getHomepageStatistics(db);
  assert.deepEqual(stats, {
    eligibleDoctors: 0,
    activeFacilities: 0,
    specialties: 0,
    completedAppointments: 0,
  });
});

test("updateHomepageConfig performs partial atomic updates and preserves unspecified fields", async () => {
  const db = createMemoryDb();
  const adminId = new ObjectId();
  const doctorA = new ObjectId();
  const doctorB = new ObjectId();
  const facilityId = new ObjectId();

  await updateHomepageConfig(db, { heroDoctorIds: [doctorA.toHexString()] }, adminId);
  const second = await updateHomepageConfig(
    db,
    { featuredSpecialistIds: [doctorB.toHexString()], featuredFacilityIds: [facilityId.toHexString()] },
    adminId,
  );
  assert.deepEqual(second.heroDoctorIds.map(String), [doctorA.toHexString()]);
  assert.deepEqual(second.featuredSpecialistIds.map(String), [doctorB.toHexString()]);
  assert.equal(String(second.updatedBy), adminId.toHexString());

  // Clearing selections।
  const cleared = await updateHomepageConfig(db, { heroDoctorIds: [] }, adminId);
  assert.deepEqual(cleared.heroDoctorIds, []);
  assert.deepEqual(cleared.featuredSpecialistIds.map(String), [doctorB.toHexString()]);
});

test("validateHomepageSelections rejects missing and ineligible doctors/facilities", async () => {
  const doctorId = new ObjectId();
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const suspendedFacilityId = new ObjectId();
  const db = createMemoryDb({
    [DOCTOR_COLLECTION]: [eligibleDoctor(doctorId, userId)],
    user: [activeUser(userId)],
    [FACILITY_COLLECTION]: [
      { _id: facilityId, name: "Active", status: "active" },
      { _id: suspendedFacilityId, name: "Suspended", status: "suspended" },
    ],
  });

  const valid = await validateHomepageSelections(db, {
    heroDoctorIds: [doctorId.toHexString()],
    featuredFacilityIds: [facilityId.toHexString()],
  });
  assert.equal(valid.valid, true);

  const missing = await validateHomepageSelections(db, {
    heroDoctorIds: [new ObjectId().toHexString()],
  });
  assert.equal(missing.valid, false);
  assert.equal(missing.invalidDoctorIds.length, 1);

  const inactive = await validateHomepageSelections(db, {
    featuredFacilityIds: [suspendedFacilityId.toHexString()],
  });
  assert.equal(inactive.valid, false);
  assert.equal(inactive.invalidFacilityIds.length, 1);
});

test("public homepage resolves ordered eligible records and excludes ineligible ones", async () => {
  const doctorA = new ObjectId();
  const doctorB = new ObjectId();
  const userA = new ObjectId();
  const userB = new ObjectId();
  const facilityA = new ObjectId();
  const facilityB = new ObjectId();
  const db = createMemoryDb({
    [DOCTOR_COLLECTION]: [
      eligibleDoctor(doctorA, userA, "Cardiology"),
      eligibleDoctor(doctorB, userB, "Neurology"),
    ],
    user: [activeUser(userA), activeUser(userB)],
    [FACILITY_COLLECTION]: [
      { _id: facilityA, name: "Clinic A", slug: "clinic-a", type: "clinic", address: "1 Road", city: "Dhaka", departmentIds: [], status: "active", createdAt: new Date(), updatedAt: new Date() },
      { _id: facilityB, name: "Clinic B", slug: "clinic-b", type: "clinic", address: "2 Road", city: "Dhaka", departmentIds: [], status: "suspended", createdAt: new Date(), updatedAt: new Date() },
    ],
    [HOMEPAGE_CONFIG_COLLECTION]: [
      {
        _id: HOMEPAGE_CONFIG_ID,
        heroDoctorIds: [doctorB, doctorA],
        featuredSpecialistIds: [doctorA],
        featuredFacilityIds: [facilityB, facilityA],
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
  });

  const homepage = await getPublicHomepage(db);
  // Order preserved; suspended facility excluded।
  assert.deepEqual(homepage.heroDoctors.map((d) => String(d.id)), [doctorB.toHexString(), doctorA.toHexString()]);
  assert.deepEqual(homepage.featuredFacilities.map((f) => String(f.id)), [facilityA.toHexString()]);
  assert.equal(homepage.statistics.eligibleDoctors, 2);
  assert.equal(homepage.statistics.activeFacilities, 1);
});

test("public specialties deduplicate and count eligible doctors deterministically", async () => {
  const db = createMemoryDb({
    [DOCTOR_COLLECTION]: [
      eligibleDoctor(new ObjectId(), new ObjectId(), "Cardiology"),
      eligibleDoctor(new ObjectId(), new ObjectId(), "Cardiology"),
      eligibleDoctor(new ObjectId(), new ObjectId(), "Neurology"),
    ],
    user: [
      activeUser(new ObjectId()),
      activeUser(new ObjectId()),
      activeUser(new ObjectId()),
    ],
  });
  // user IDs must match doctor userIds for eligibility; rebuild with matching IDs.
  const u1 = new ObjectId();
  const u2 = new ObjectId();
  const u3 = new ObjectId();
  const db2 = createMemoryDb({
    [DOCTOR_COLLECTION]: [
      eligibleDoctor(new ObjectId(), u1, "Cardiology"),
      eligibleDoctor(new ObjectId(), u2, "Cardiology"),
      eligibleDoctor(new ObjectId(), u3, "Neurology"),
    ],
    user: [activeUser(u1), activeUser(u2), activeUser(u3)],
  });
  void db;
  const specialties = await listPublicSpecialties(db2);
  assert.deepEqual(specialties, [
    { specialty: "Cardiology", doctorCount: 2 },
    { specialty: "Neurology", doctorCount: 1 },
  ]);
});

test("public testimonials expose only safe fields and exclude ineligible doctors", async () => {
  const doctorId = new ObjectId();
  const userId = new ObjectId();
  const db = createMemoryDb({
    [DOCTOR_COLLECTION]: [eligibleDoctor(doctorId, userId)],
    user: [activeUser(userId)],
    [REVIEW_COLLECTION]: [
      { _id: new ObjectId(), doctorId, patientId: new ObjectId(), rating: 5, feedback: "Great care", createdAt: new Date() },
    ],
  });
  const testimonials = await listPublicTestimonials(db);
  assert.equal(testimonials.length, 1);
  assert.equal(testimonials[0]?.feedback, "Great care");
  assert.equal("patientId" in (testimonials[0] ?? {}), false);
});

test("homepage statistics count completed appointments accurately", async () => {
  const db = createMemoryDb({
    [APPOINTMENT_COLLECTION]: [
      { _id: new ObjectId(), status: "completed" },
      { _id: new ObjectId(), status: "completed" },
      { _id: new ObjectId(), status: "cancelled" },
    ],
  });
  const stats = await getHomepageStatistics(db);
  assert.equal(stats.completedAppointments, 2);
});

test("public homepage endpoint is accessible without authentication", async (context) => {
  // Injected in-memory DB — কোনো real MongoDB connection তৈরি হয় না, তাই process স্বাভাবিকভাবে শেষ হয়।
  const doctorId = new ObjectId();
  const userId = new ObjectId();
  const facilityId = new ObjectId();
  const db = createMemoryDb({
    [DOCTOR_COLLECTION]: [eligibleDoctor(doctorId, userId, "Cardiology")],
    user: [activeUser(userId)],
    [FACILITY_COLLECTION]: [
      {
        _id: facilityId,
        name: "Clinic A",
        slug: "clinic-a",
        type: "clinic",
        address: "1 Road",
        city: "Dhaka",
        departmentIds: [],
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    [HOMEPAGE_CONFIG_COLLECTION]: [
      {
        _id: HOMEPAGE_CONFIG_ID,
        heroDoctorIds: [doctorId],
        featuredSpecialistIds: [doctorId],
        featuredFacilityIds: [facilityId],
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
  });

  const testApp = express();
  testApp.use(
    "/api/homepage",
    createHomepageRouter({ getMongoConnection: async () => ({ db, client: {} }) as never }),
  );
  const server = testApp.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const res = await fetch(`http://127.0.0.1:${address.port}/api/homepage`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    success: boolean;
    data: {
      heroDoctors: Array<{ id: string }>;
      featuredSpecialists: Array<{ id: string }>;
      featuredFacilities: Array<{ id: string }>;
      specialties: Array<{ specialty: string; doctorCount: number }>;
      statistics: { eligibleDoctors: number; activeFacilities: number };
      testimonials: unknown[];
    };
  };
  assert.equal(body.success, true);
  assert.deepEqual(body.data.heroDoctors.map((d) => d.id), [doctorId.toHexString()]);
  assert.deepEqual(body.data.featuredSpecialists.map((d) => d.id), [doctorId.toHexString()]);
  assert.deepEqual(body.data.featuredFacilities.map((f) => f.id), [facilityId.toHexString()]);
  assert.deepEqual(body.data.specialties, [{ specialty: "Cardiology", doctorCount: 1 }]);
  assert.equal(body.data.statistics.eligibleDoctors, 1);
  assert.equal(body.data.statistics.activeFacilities, 1);
  assert.ok(Array.isArray(body.data.testimonials));
});

test("admin homepage endpoints require authentication", async (context) => {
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
  const getRes = await fetch(`${base}/api/admin/homepage`);
  assert.equal(getRes.status, 401);
  await getRes.text();
  const patchRes = await fetch(`${base}/api/admin/homepage`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ heroDoctorIds: [] }),
  });
  assert.equal(patchRes.status, 401);
  await patchRes.text();
});
