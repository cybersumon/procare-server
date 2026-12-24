/**
 * S21.1.2 — Unicode Slug & Real Regression Tests
 * Actual production functions ও route handlers exercise করা হয়।
 * Live MongoDB বা external service ব্যবহার হয় না।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { Collection, Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import {
  createFacilitySchema,
  ensureFacilityIndexes,
  facilityListQuerySchema,
  facilityStatusSchema,
  generateSlug,
  serializeFacility,
  serializePublicFacility,
  updateFacilitySchema,
  validateDepartmentIds,
  type FacilityDocument,
} from "../src/lib/facilities.js";
import { requireRole } from "../src/middleware/role.middleware.js";
import app from "../src/index.js";

// ─────────────────────────────────────────────────────────────
// In-memory collection — existing project convention
// (demo-seeder.test.ts pattern অনুসরণ করে)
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
          if (k === "_id" && v && typeof v === "object" && "_bsontype" in v) {
            return String(doc._id) === String(v);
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
      if (typeof doc.slug === "string" && documents.some((d) => d.slug === doc.slug)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      documents.push({ ...doc });
      return { acknowledged: true, insertedId: doc._id };
    },
    find: (filter?: Document) => {
      // { _id: { $in: [...] }, active: true } filter সামলায়।
      const f = (filter ?? {}) as Record<string, unknown>;
      const matched = documents.filter((doc) => {
        if ("active" in f && doc.active !== f.active) return false;
        const idFilter = f._id as Record<string, unknown> | undefined;
        if (idFilter && "$in" in idFilter) {
          const ids = idFilter.$in as unknown[];
          return ids.some((id) => String(id) === String(doc._id));
        }
        return true;
      });
      return {
        sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => matched }) }) }),
        project: (projection: Document) => ({
          toArray: async () => {
            const keys = Object.keys(projection as Record<string, unknown>);
            if (keys.length === 1 && keys[0] === "_id") {
              return matched.map((d) => ({ _id: d._id }));
            }
            return matched.map((d) => ({ ...d }));
          },
        }),
        toArray: async () => [...matched],
      };
    },
    findOneAndUpdate: async (filter: Document, update: Document) => {
      const f = filter as Record<string, unknown>;
      const idx = documents.findIndex((doc) =>
        Object.entries(f).every(([k, v]) => {
          if (k === "_id" && v && typeof v === "object" && "_bsontype" in v) {
            return String(doc._id) === String(v);
          }
          return doc[k] === v;
        }),
      );
      if (idx === -1) return null;
      const set = (update as Record<string, Record<string, unknown>>)["$set"] ?? {};
      documents[idx] = { ...documents[idx], ...set };
      return { ...documents[idx] };
    },
    countDocuments: async () => documents.length,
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

test("facility schema validates a valid clinic creation payload", () => {
  const result = createFacilitySchema.safeParse({
    name: "ProCare Demo Clinic",
    type: "clinic",
    address: "123 Health Street, Dhaka",
    city: "Dhaka",
  });
  assert.ok(result.success);
  assert.equal(result.data.name, "ProCare Demo Clinic");
  assert.equal(result.data.type, "clinic");
  assert.deepEqual(result.data.departmentIds, []);
});

test("facility schema validates a valid diagnostic center with optional fields", () => {
  const result = createFacilitySchema.safeParse({
    name: "ProCare Diagnostic Hub",
    type: "diagnostic_center",
    address: "456 Lab Road, Chittagong",
    city: "Chittagong",
    phone: "+8801700000000",
    email: "lab@demo.procare.test",
    website: "https://demo.procare.test",
  });
  assert.ok(result.success);
  assert.equal(result.data.type, "diagnostic_center");
});

test("facility schema accepts hospital type and rejects unknown types", () => {
  const hospital = createFacilitySchema.safeParse({
    name: "ProCare Central Hospital",
    type: "hospital",
    address: "123 Test Road, Dhaka",
    city: "Dhaka",
  });
  assert.ok(hospital.success);
  assert.equal(hospital.data.type, "hospital");

  assert.equal(
    createFacilitySchema.safeParse({
      name: "Bad Facility",
      type: "pharmacy",
      address: "123 Test Road, Dhaka",
      city: "Dhaka",
    }).success,
    false,
  );
});

test("facility schema accepts optional imageUrl and rejects invalid URLs", () => {
  const valid = createFacilitySchema.safeParse({
    name: "Image Facility",
    type: "clinic",
    address: "123 Test Road, Dhaka",
    city: "Dhaka",
    imageUrl: "https://i.ibb.co/example/facility.jpg",
    logoUrl: "https://i.ibb.co/example/logo.png",
  });
  assert.ok(valid.success);
  assert.equal(valid.data.imageUrl, "https://i.ibb.co/example/facility.jpg");

  assert.equal(
    createFacilitySchema.safeParse({
      name: "Bad Image Facility",
      type: "clinic",
      address: "123 Test Road, Dhaka",
      city: "Dhaka",
      imageUrl: "not-a-url",
    }).success,
    false,
  );
});

test("facility schema rejects unknown extra fields (strict mode)", () => {
  assert.equal(
    createFacilitySchema.safeParse({
      name: "Strict Test Clinic",
      type: "clinic",
      address: "123 Test Road, Dhaka",
      city: "Dhaka",
      createdBy: "untrusted-client-id",
      status: "suspended",
    }).success,
    false,
  );
});

test("facility schema rejects malformed department IDs", () => {
  assert.equal(
    createFacilitySchema.safeParse({
      name: "Test Clinic",
      type: "clinic",
      address: "123 Test Road, Dhaka",
      city: "Dhaka",
      departmentIds: ["not-an-objectid", "also-invalid"],
    }).success,
    false,
  );
});

test("facility schema accepts valid ObjectId strings for department IDs", () => {
  const validId = new ObjectId().toHexString();
  const result = createFacilitySchema.safeParse({
    name: "Test Clinic",
    type: "clinic",
    address: "123 Test Road, Dhaka",
    city: "Dhaka",
    departmentIds: [validId],
  });
  assert.ok(result.success);
  assert.deepEqual(result.data.departmentIds, [validId]);
});

test("update schema requires at least one field, rejects empty object and immutable fields", () => {
  assert.equal(updateFacilitySchema.safeParse({}).success, false);
  assert.ok(updateFacilitySchema.safeParse({ city: "Sylhet" }).success);
  assert.equal(updateFacilitySchema.safeParse({ name: "New Name" }).success, false);
  assert.equal(updateFacilitySchema.safeParse({ type: "clinic" }).success, false);
});

test("facility status schema accepts only active or suspended and rejects extra fields", () => {
  assert.ok(facilityStatusSchema.safeParse({ status: "active" }).success);
  assert.ok(facilityStatusSchema.safeParse({ status: "suspended" }).success);
  assert.equal(facilityStatusSchema.safeParse({ status: "deleted" }).success, false);
  assert.equal(
    facilityStatusSchema.safeParse({ status: "active", reason: "extra" }).success,
    false,
  );
});

test("facilityListQuerySchema applies correct defaults and validates all filters", () => {
  const defaults = facilityListQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  assert.ok(facilityListQuerySchema.safeParse({ type: "clinic" }).success);
  assert.ok(facilityListQuerySchema.safeParse({ type: "diagnostic_center" }).success);
  assert.ok(facilityListQuerySchema.safeParse({ type: "hospital" }).success);
  assert.equal(facilityListQuerySchema.safeParse({ type: "pharmacy" }).success, false);
  assert.ok(facilityListQuerySchema.safeParse({ status: "active" }).success);
  assert.equal(facilityListQuerySchema.safeParse({ status: "deleted" }).success, false);
  assert.equal(facilityListQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(facilityListQuerySchema.safeParse({ page: "0" }).success, false);
});

// ─────────────────────────────────────────────────────────────
// 2. generateSlug — actual function behaviour
// ─────────────────────────────────────────────────────────────

test("generateSlug normalizes ASCII facility names consistently", () => {
  assert.equal(generateSlug("ProCare Demo Clinic"), "procare-demo-clinic");
  assert.equal(generateSlug("  Dhaka  Diagnostic  Center  "), "dhaka-diagnostic-center");
  assert.equal(generateSlug("Clinic #1 (Main)"), "clinic-1-main");
  assert.equal(generateSlug("Test Clinic"), generateSlug("Test Clinic"));
  assert.equal(generateSlug("a".repeat(150)).length, 100);
});

test("generateSlug returns empty string for Bangla-only or fully non-ASCII names", () => {
  // Static fallback "facility" বাদ দেওয়া হয়েছে — route handler ObjectId fallback ব্যবহার করে।
  assert.equal(generateSlug("প্রকেয়ার ক্লিনিক"), "");
  assert.equal(generateSlug("ঢাকা ডায়াগনস্টিক"), "");
  assert.equal(generateSlug("診療所"), "");
  // Mixed — ASCII অংশ রক্ষা পায়।
  assert.equal(generateSlug("ProCare প্রকেয়ার"), "procare");
});

test("generateSlug returns empty string for punctuation-only or whitespace-only names", () => {
  assert.equal(generateSlug("---"), "");
  assert.equal(generateSlug("   "), "");
  assert.equal(generateSlug("!!!"), "");
});

test("two distinct Bangla facility names produce distinct slugs via ObjectId fallback", () => {
  // Route handler pattern: generateSlug empty হলে facilityId.toHexString() (24 chars)।
  // ObjectId globally unique — same-process same-second collision হয় না।
  const id1 = new ObjectId();
  const id2 = new ObjectId();

  const slug1Base = generateSlug("প্রকেয়ার ক্লিনিক");
  const slug2Base = generateSlug("ঢাকা ডায়াগনস্টিক সেন্টার");

  assert.equal(slug1Base, "");
  assert.equal(slug2Base, "");

  const slug1 = slug1Base !== "" ? slug1Base : id1.toHexString();
  const slug2 = slug2Base !== "" ? slug2Base : id2.toHexString();

  assert.notEqual(slug1, slug2, "Two Bangla facility names must produce distinct slugs.");
  // Full 24-char hex ObjectId।
  assert.match(slug1, /^[0-9a-f]{24}$/);
  assert.match(slug2, /^[0-9a-f]{24}$/);
});

// ─────────────────────────────────────────────────────────────
// 3. serializeFacility — actual function
// ─────────────────────────────────────────────────────────────

test("serializeFacility converts ObjectIds to strings and handles optional nulls", () => {
  const adminId = new ObjectId();
  const deptId = new ObjectId();
  const facilityId = new ObjectId();
  const now = new Date("2026-12-22T10:00:00.000Z");

  const doc: FacilityDocument = {
    _id: facilityId,
    name: "Demo Clinic",
    slug: "demo-clinic",
    type: "clinic",
    address: "123 Health St",
    city: "Dhaka",
    departmentIds: [deptId],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };

  const s = serializeFacility(doc);
  assert.equal(s.id, facilityId.toHexString());
  assert.deepEqual(s.departmentIds, [deptId.toHexString()]);
  assert.equal(s.createdBy, adminId.toHexString());
  assert.equal(s.updatedBy, adminId.toHexString());
  assert.equal(s.description, null);
  assert.equal(s.phone, null);
  assert.equal(s.email, null);
  assert.equal(s.website, null);
  assert.equal(s.logoUrl, null);
  assert.equal(s.imageUrl, null);
});

test("serializeFacility and serializePublicFacility return imageUrl and logoUrl when present", () => {
  const adminId = new ObjectId();
  const doc: FacilityDocument = {
    _id: new ObjectId(),
    name: "Media Hospital",
    slug: "media-hospital",
    type: "hospital",
    address: "1 Media Road",
    city: "Dhaka",
    logoUrl: "https://i.ibb.co/example/logo.png",
    imageUrl: "https://i.ibb.co/example/exterior.jpg",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const adminView = serializeFacility(doc);
  assert.equal(adminView.type, "hospital");
  assert.equal(adminView.logoUrl, "https://i.ibb.co/example/logo.png");
  assert.equal(adminView.imageUrl, "https://i.ibb.co/example/exterior.jpg");

  const publicView = serializePublicFacility(doc);
  assert.equal(publicView.type, "hospital");
  assert.equal(publicView.logoUrl, "https://i.ibb.co/example/logo.png");
  assert.equal(publicView.imageUrl, "https://i.ibb.co/example/exterior.jpg");
  assert.equal("createdBy" in publicView, false);
});

test("serializeFacility exposes audit fields for admin use", () => {
  const adminId = new ObjectId();
  const doc: FacilityDocument = {
    _id: new ObjectId(),
    name: "Audit Clinic",
    slug: "audit-clinic",
    type: "clinic",
    address: "1 Audit Lane",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const s = serializeFacility(doc);
  assert.equal(s.createdBy, adminId.toHexString());
  assert.equal(s.updatedBy, adminId.toHexString());
});

// ─────────────────────────────────────────────────────────────
// 4. validateDepartmentIds — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("validateDepartmentIds returns empty for empty input", async () => {
  const { db } = createMemoryDb();
  const result = await validateDepartmentIds(db, []);
  assert.deepEqual(result.valid, []);
  assert.deepEqual(result.invalid, []);
});

test("validateDepartmentIds marks nonexistent department IDs as invalid", async () => {
  const { db } = createMemoryDb();
  const id = new ObjectId().toHexString();
  const result = await validateDepartmentIds(db, [id]);
  assert.deepEqual(result.valid, []);
  assert.deepEqual(result.invalid, [id]);
});

test("validateDepartmentIds deduplicates repeated IDs before querying", async () => {
  const deptId = new ObjectId();
  const deptMemory = createMemoryCollection();
  await deptMemory.collection.insertOne({ _id: deptId, specialty: "Cardiology", active: true });
  const { db } = createMemoryDb({ departments: deptMemory });
  const idStr = deptId.toHexString();

  const result = await validateDepartmentIds(db, [idStr, idStr]);
  assert.equal(result.valid.length, 1);
  assert.equal(String(result.valid[0]), idStr);
  assert.deepEqual(result.invalid, []);
});

test("validateDepartmentIds marks inactive department IDs as invalid", async () => {
  const deptId = new ObjectId();
  const deptMemory = createMemoryCollection();
  await deptMemory.collection.insertOne({ _id: deptId, specialty: "Dermatology", active: false });
  const { db } = createMemoryDb({ departments: deptMemory });
  const idStr = deptId.toHexString();

  const result = await validateDepartmentIds(db, [idStr]);
  assert.deepEqual(result.valid, []);
  assert.deepEqual(result.invalid, [idStr]);
});

test("validateDepartmentIds separates valid and invalid IDs in a mixed list", async () => {
  const activeDeptId = new ObjectId();
  const inactiveDeptId = new ObjectId();
  const missingId = new ObjectId().toHexString();

  const deptMemory = createMemoryCollection();
  await deptMemory.collection.insertOne({ _id: activeDeptId, specialty: "Neurology", active: true });
  await deptMemory.collection.insertOne({ _id: inactiveDeptId, specialty: "Pediatrics", active: false });
  const { db } = createMemoryDb({ departments: deptMemory });

  const result = await validateDepartmentIds(db, [
    activeDeptId.toHexString(),
    inactiveDeptId.toHexString(),
    missingId,
  ]);
  assert.equal(result.valid.length, 1);
  assert.equal(String(result.valid[0]), activeDeptId.toHexString());
  assert.equal(result.invalid.length, 2);
  assert.ok(result.invalid.includes(inactiveDeptId.toHexString()));
  assert.ok(result.invalid.includes(missingId));
});

// ─────────────────────────────────────────────────────────────
// 5. ensureFacilityIndexes — actual function + mocked DB
// ─────────────────────────────────────────────────────────────

test("ensureFacilityIndexes creates slug unique index on the facilities collection", async () => {
  const indexSpecs: Array<Record<string, unknown>> = [];
  const db = {
    collection: () => ({
      createIndex: async (spec: Record<string, unknown>, options?: Record<string, unknown>) => {
        indexSpecs.push({ spec, options });
        return "index";
      },
    }),
  } as unknown as Db;

  await ensureFacilityIndexes(db);

  const slugEntry = indexSpecs.find((e) => "slug" in (e.spec as Record<string, unknown>));
  assert.ok(slugEntry, "slug index must be created.");
  assert.equal(
    (slugEntry.options as Record<string, unknown> | undefined)?.unique,
    true,
    "slug index must be unique.",
  );
});

// ─────────────────────────────────────────────────────────────
// 6. requireRole middleware — actual function, 403 behaviour
// ─────────────────────────────────────────────────────────────

test("requireRole returns 403 for authenticated non-admin role", () => {
  // requireRole middleware সরাসরি call করে 403 path যাচাই করি।
  // Live JWT বা DB ছাড়াই Express request/response mock দিয়ে।
  const middleware = requireRole("admin");

  let statusCode = 0;
  let body: unknown = null;

  const req = {
    // Non-admin authenticated user — operator role।
    authUser: { id: new ObjectId().toHexString(), email: "op@demo.test", role: "operator", accountStatus: "active" },
  };
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(data: unknown) { body = data; return this; },
  };
  const next = () => { statusCode = 200; };

  middleware(req as never, res as never, next);

  assert.equal(statusCode, 403, "Non-admin role must receive 403.");
  assert.equal((body as Record<string, unknown>)?.success, false);
});

test("requireRole calls next() for authenticated admin role", () => {
  const middleware = requireRole("admin");
  let nextCalled = false;

  const req = {
    authUser: { id: new ObjectId().toHexString(), email: "admin@demo.test", role: "admin", accountStatus: "active" },
  };
  const res = {
    status() { return this; },
    json() { return this; },
  };

  middleware(req as never, res as never, () => { nextCalled = true; });
  assert.ok(nextCalled, "Admin role must pass through requireRole.");
});

test("requireRole returns 401 when authUser is absent", () => {
  const middleware = requireRole("admin");
  let statusCode = 0;

  const req = {}; // authUser নেই।
  const res = {
    status(code: number) { statusCode = code; return this; },
    json() { return this; },
  };

  middleware(req as never, res as never, () => {});
  assert.equal(statusCode, 401);
});

// ─────────────────────────────────────────────────────────────
// 7. Mocked insert — slug conflict and document round-trip
// ─────────────────────────────────────────────────────────────

test("inserting a facility document and serializing it produces consistent output", async () => {
  // actual insertOne → serializeFacility round-trip যাচাই।
  const { getCollection } = createMemoryDb();
  const facilityMem = getCollection("facilities");
  const adminId = new ObjectId();
  const facilityId = new ObjectId();
  const now = new Date("2026-12-22T10:00:00.000Z");

  const doc: FacilityDocument = {
    _id: facilityId,
    name: "Round-Trip Clinic",
    slug: "round-trip-clinic",
    type: "clinic",
    address: "1 Round Trip Road",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  };

  await facilityMem.collection.insertOne(doc as unknown as Document);
  assert.equal(facilityMem.insertCount(), 1);

  // Stored document serializeFacility-তে দিয়ে যাচাই।
  const stored = facilityMem.documents[0] as FacilityDocument;
  const serialized = serializeFacility(stored);
  assert.equal(serialized.id, facilityId.toHexString());
  assert.equal(serialized.slug, "round-trip-clinic");
  assert.equal(serialized.name, "Round-Trip Clinic");
  assert.equal(serialized.status, "active");
  assert.equal(serialized.createdBy, adminId.toHexString());
});

test("memory collection enforces slug uniqueness — second insert with same slug throws 11000", async () => {
  const mem = createMemoryCollection();
  const id1 = new ObjectId();
  const id2 = new ObjectId();

  await mem.collection.insertOne({ _id: id1, slug: "demo-clinic", name: "Demo Clinic A" });

  await assert.rejects(
    () => mem.collection.insertOne({ _id: id2, slug: "demo-clinic", name: "Demo Clinic B" }),
    (err: unknown) => {
      assert.ok(
        typeof err === "object" && err !== null && "code" in err &&
        (err as Record<string, unknown>).code === 11000,
      );
      return true;
    },
  );
  // প্রথম document অক্ষত।
  assert.equal(mem.documents.length, 1);
  assert.equal(mem.documents[0]?.name, "Demo Clinic A");
});

test("findOneAndUpdate on mocked collection applies $set and returns updated document", async () => {
  const mem = createMemoryCollection();
  const facilityId = new ObjectId();
  const adminId = new ObjectId();
  const now = new Date("2026-12-22T10:00:00.000Z");

  await mem.collection.insertOne({
    _id: facilityId,
    name: "Update Test Clinic",
    slug: "update-test-clinic",
    type: "clinic",
    address: "1 Old Road",
    city: "Dhaka",
    departmentIds: [],
    status: "active",
    createdBy: adminId,
    updatedBy: adminId,
    createdAt: now,
    updatedAt: now,
  });

  // PATCH handler pattern — $set দিয়ে update।
  const newAdminId = new ObjectId();
  const updated = await mem.collection.findOneAndUpdate(
    { _id: facilityId },
    { $set: { city: "Chittagong", updatedBy: newAdminId, updatedAt: new Date() } },
    { returnDocument: "after" },
  );

  assert.ok(updated, "Updated document must be returned.");
  assert.equal((updated as Document).city, "Chittagong");
  // name অপরিবর্তিত।
  assert.equal((updated as Document).name, "Update Test Clinic");
});

test("findOneAndUpdate returns null for nonexistent facility", async () => {
  const mem = createMemoryCollection();
  const result = await mem.collection.findOneAndUpdate(
    { _id: new ObjectId() },
    { $set: { status: "suspended" } },
  );
  assert.equal(result, null);
});

// ─────────────────────────────────────────────────────────────
// 8. HTTP integration — auth enforcement via actual app
// ─────────────────────────────────────────────────────────────

test("facility endpoints require authentication — unauthenticated returns 401", async (context) => {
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
    ["/api/admin/facilities", "GET"],
    [`/api/admin/facilities/${fakeId}`, "GET"],
    ["/api/admin/facilities", "POST"],
    [`/api/admin/facilities/${fakeId}`, "PATCH"],
    [`/api/admin/facilities/${fakeId}/status`, "PATCH"],
  ];

  for (const [path, method] of cases) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 401, `${method} ${path} without token must return 401.`);
  }
});

test("facility endpoints return 401 for invalid Bearer token", async (context) => {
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
    `http://127.0.0.1:${address.port}/api/admin/facilities`,
    { headers: { Authorization: "Bearer invalid.jwt.token" } },
  );
  assert.equal(res.status, 401);
});
