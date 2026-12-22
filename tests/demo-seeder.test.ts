import assert from "node:assert/strict";
import test from "node:test";
import type { Collection, Db, Document } from "mongodb";

import {
  assertDemoSeedWriteConfirmed,
  buildDemoSeedUsers,
  createDeterministicObjectId,
  createDeterministicUuid,
  DEMO_SEED_CONFIRMATION,
  insertDemoDocument,
  isDemoSlotAvailable,
  parseDemoSeedMode,
  seedDemoDatabase,
} from "../src/lib/demo-seeder.js";
import { parseDemoSeedConfig } from "../src/config/env.js";

function validDemoEnvironment(): Record<string, string> {
  return {
    DEMO_MONGODB_URI: "mongodb://localhost:27017/procare_demo",
    DEMO_MONGODB_ALLOWED_HOST: "localhost",
    DEMO_MONGODB_DB_NAME: "procare_demo",
    DEMO_BETTER_AUTH_SECRET: "a".repeat(32),
    DEMO_BETTER_AUTH_URL: "http://localhost:5000",
    DEMO_ADMIN_EMAIL: "admin@demo.procare.test",
    DEMO_ADMIN_PASSWORD: "synthetic-admin-password",
    DEMO_OPERATOR_PASSWORD: "synthetic-operator-password",
    DEMO_PATIENT_PASSWORD: "synthetic-patient-password",
    DEMO_DOCTOR_PASSWORD: "synthetic-doctor-password",
    NODE_ENV: "test",
  };
}

function createMemoryCollection(): {
  collection: Pick<Collection<Document>, "findOne" | "insertOne">;
  documents: Document[];
  getInsertCount: () => number;
} {
  const documents: Document[] = [];
  let insertCount = 0;
  const collection: Pick<Collection<Document>, "findOne" | "insertOne"> = {
    findOne: async (filter) => {
      const found = documents.find((document) =>
        Object.entries(filter).every(([key, value]) => {
          if (
            key === "_id" &&
            typeof value === "object" &&
            value !== null &&
            "_bsontype" in value
          ) {
            return String(document._id) === String(value);
          }
          return document[key] === value;
        }),
      );
      return found ? { ...found } : null;
    },
    insertOne: async (document) => {
      insertCount += 1;
      if (documents.some((item) => String(item._id) === String(document._id))) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      documents.push({ ...document });
      return { acknowledged: true, insertedId: document._id };
    },
  };
  return { collection, documents, getInsertCount: () => insertCount };
}

test("demo seeding defaults to dry-run and requires explicit apply confirmation", () => {
  assert.equal(parseDemoSeedMode([]), "dry-run");
  assert.equal(parseDemoSeedMode(["--dry-run"]), "dry-run");
  assert.equal(parseDemoSeedMode(["--apply"]), "apply");
  assert.throws(() => parseDemoSeedMode(["--apply", "--dry-run"]));
  assert.throws(() => assertDemoSeedWriteConfirmed("apply", undefined));
  assert.doesNotThrow(() =>
    assertDemoSeedWriteConfirmed("apply", DEMO_SEED_CONFIRMATION),
  );
  assert.doesNotThrow(() => assertDemoSeedWriteConfirmed("dry-run", undefined));
});

test("demo target validation rejects production and non-demo remote hosts", () => {
  const productionEnvironment = {
    ...validDemoEnvironment(),
    NODE_ENV: "production",
  };
  assert.throws(() => parseDemoSeedConfig(productionEnvironment), /production/i);

  const unrelatedRemoteEnvironment = {
    ...validDemoEnvironment(),
    DEMO_MONGODB_URI: "mongodb+srv://user:password@cluster.example.net/app",
    DEMO_MONGODB_ALLOWED_HOST: "cluster.example.net",
  };
  assert.throws(() => parseDemoSeedConfig(unrelatedRemoteEnvironment), /procare_demo database path/i);

  const demoRemoteEnvironment = {
    ...validDemoEnvironment(),
    DEMO_MONGODB_URI: "mongodb+srv://user:password@cluster-demo.example.net/procare_demo",
    DEMO_MONGODB_ALLOWED_HOST: "cluster-demo.example.net",
  };
  assert.equal(parseDemoSeedConfig(demoRemoteEnvironment).databaseName, "procare_demo");

  const unapprovedRemoteEnvironment = {
    ...demoRemoteEnvironment,
    DEMO_MONGODB_ALLOWED_HOST: "other-demo.example.net",
  };
  assert.throws(() => parseDemoSeedConfig(unapprovedRemoteEnvironment), /exact approved host/i);

  const ambiguousEnvironment = {
    ...validDemoEnvironment(),
    DEMO_MONGODB_URI: "mongodb://localhost:27017/",
  };
  assert.throws(() => parseDemoSeedConfig(ambiguousEnvironment), /procare_demo database path/i);

  const missingApprovedHost = { ...validDemoEnvironment() };
  delete missingApprovedHost.DEMO_MONGODB_ALLOWED_HOST;
  assert.throws(() => parseDemoSeedConfig(missingApprovedHost), /DEMO_MONGODB_ALLOWED_HOST/i);
});

test("demo identity references and account counts are deterministic", () => {
  const passwords = {
    admin: "synthetic-admin-password",
    operator: "synthetic-operator-password",
    patient: "synthetic-patient-password",
    doctor: "synthetic-doctor-password",
  };
  const users = buildDemoSeedUsers("admin@demo.procare.test", passwords);
  const repeatedUsers = buildDemoSeedUsers("admin@demo.procare.test", passwords);

  assert.equal(users.length, 25);
  assert.deepEqual(
    users.map(({ key, id, email, role }) => ({ key, id: String(id), email, role })),
    repeatedUsers.map(({ key, id, email, role }) => ({ key, id: String(id), email, role })),
  );
  assert.equal(users.filter((user) => user.role === "operator").length, 2);
  assert.equal(users.filter((user) => user.role === "user").length, 10);
  assert.equal(users.filter((user) => user.role === "doctor").length, 12);
  assert.equal(
    String(createDeterministicObjectId("same-key")),
    String(createDeterministicObjectId("same-key")),
  );
  assert.match(createDeterministicUuid("support-key"), /^[0-9a-f-]{36}$/);
});

test("dry-run is read-only and apply is idempotent without overwriting collisions", async () => {
  const memory = createMemoryCollection();
  const seedKey = "s17:test:record";
  const document = {
    _id: createDeterministicObjectId(seedKey),
    demoSeedKey: seedKey,
    value: "synthetic",
  };

  const preview = await insertDemoDocument(memory.collection, document, "dry-run");
  assert.equal(preview.result, "would_create");
  assert.equal(memory.getInsertCount(), 0);

  const firstApply = await insertDemoDocument(memory.collection, document, "apply");
  const repeatedApply = await insertDemoDocument(memory.collection, document, "apply");
  assert.equal(firstApply.result, "created");
  assert.equal(repeatedApply.result, "existing");
  assert.equal(memory.getInsertCount(), 1);
  assert.equal(memory.documents.length, 1);

  const unrelated = {
    ...document,
    demoSeedKey: "unrelated-record",
    value: "must-not-be-overwritten",
  };
  await assert.rejects(insertDemoDocument(memory.collection, unrelated, "apply"));
  assert.equal(memory.documents[0]?.value, "synthetic");
  assert.equal(memory.getInsertCount(), 1);
});

test("demo appointments only use future, available schedule slots", () => {
  const now = new Date("2026-12-22T00:00:00.000Z");
  const available = {
    state: "available",
    startAt: new Date("2026-12-23T04:00:00.000Z"),
    endAt: new Date("2026-12-23T04:30:00.000Z"),
  };
  assert.equal(isDemoSlotAvailable(available, now), true);
  assert.equal(isDemoSlotAvailable({ ...available, state: "booked" }, now), false);
  assert.equal(
    isDemoSlotAvailable({ ...available, startAt: new Date("2026-12-21T00:00:00.000Z") }, now),
    false,
  );
});

test("dry-run reports safe fixture targets without database writes", async () => {
  const collections = new Map<string, ReturnType<typeof createMemoryCollection>>();
  const db = {
    collection(name: string) {
      let memory = collections.get(name);
      if (!memory) {
        memory = createMemoryCollection();
        collections.set(name, memory);
      }
      return memory.collection;
    },
  } as unknown as Db;

  const summary = await seedDemoDatabase({
    db,
    mode: "dry-run",
    adminEmail: "admin@demo.procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    now: new Date("2026-12-22T00:00:00.000Z"),
  });

  assert.equal(summary.entities.users.wouldCreate, 25);
  assert.equal(summary.entities.departments.wouldCreate, 6);
  assert.equal(summary.entities.doctorProfiles.wouldCreate, 12);
  assert.equal(summary.entities.availabilitySlots.wouldCreate, 60);
  assert.equal(summary.entities.availabilitySlots.availableNow, 60);
  assert.equal(summary.entities.appointments.wouldCreate, 30);
  assert.equal(summary.entities.supportTickets.wouldCreate, 5);
  assert.equal(summary.clinicLabels, 3);
  assert.equal(summary.skippedTargets.payments.seeded, 0);
  assert.equal(summary.skippedTargets.reviews.seeded, 0);
  assert.equal(summary.skippedTargets.prescriptions.seeded, 0);
  assert.equal(
    [...collections.values()].reduce(
      (total, memory) => total + memory.getInsertCount(),
      0,
    ),
    0,
  );
});
