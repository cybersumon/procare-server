import assert from "node:assert/strict";
import dns from "node:dns";
import test from "node:test";
import { ObjectId, type Collection, type Db, type Document } from "mongodb";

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
  type DemoAuthAdapter,
} from "../src/lib/demo-seeder.js";
import { getDemoSeedConfig, parseDemoSeedConfig } from "../src/config/env.js";
import {
  HOMEPAGE_CONFIG_COLLECTION,
  HOMEPAGE_CONFIG_ID,
  HOMEPAGE_LIMITS,
} from "../src/lib/homepage.js";
import { DOCTOR_COLLECTION } from "../src/lib/doctor-verification.js";
import { FACILITY_COLLECTION } from "../src/lib/facilities.js";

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
  collection: Pick<Collection<Document>, "findOne" | "insertOne" | "createIndex">;
  documents: Document[];
  getInsertCount: () => number;
} {
  const documents: Document[] = [];
  let insertCount = 0;
  const collection: Pick<Collection<Document>, "findOne" | "insertOne" | "createIndex"> = {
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
    createIndex: async () => "ok",
  };
  return { collection, documents, getInsertCount: () => insertCount };
}

function createMemoryDb(): {
  db: Db;
  collections: Map<string, ReturnType<typeof createMemoryCollection>>;
} {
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
  return { db, collections };
}

function createFakeAuth(db: Db): DemoAuthAdapter {
  const credentials = new Map<string, string>();
  return {
    hashPassword: async (password) => `hashed:${password}`,
    createUser: async (user) => {
      // Better Auth-এর মতো "user" collection-এ persist করি, যাতে seeder যাচাই করতে পারে।
      await db.collection("user").insertOne({
        _id: new ObjectId(user.id),
        id: user.id,
        email: user.email,
        name: user.name,
        image: user.image,
        emailVerified: user.emailVerified,
        role: user.role,
        accountStatus: user.accountStatus,
        tokenVersion: user.tokenVersion,
        demoSeedKey: user.demoSeedKey,
      });
      return { id: user.id };
    },
    findCredentialAccount: async (userId) => {
      const password = credentials.get(userId);
      return password ? { password } : null;
    },
    linkCredentialAccount: async (account) => {
      credentials.set(account.userId, account.password);
      return { acknowledged: true };
    },
  };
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

test("demo seed config applies configured DNS servers like the API config", () => {
  const originalDns = process.env.MONGODB_DNS_SERVERS;
  const originalDemo = {
    DEMO_MONGODB_URI: process.env.DEMO_MONGODB_URI,
    DEMO_MONGODB_ALLOWED_HOST: process.env.DEMO_MONGODB_ALLOWED_HOST,
    DEMO_MONGODB_DB_NAME: process.env.DEMO_MONGODB_DB_NAME,
    DEMO_BETTER_AUTH_SECRET: process.env.DEMO_BETTER_AUTH_SECRET,
    DEMO_BETTER_AUTH_URL: process.env.DEMO_BETTER_AUTH_URL,
    DEMO_ADMIN_EMAIL: process.env.DEMO_ADMIN_EMAIL,
    DEMO_ADMIN_PASSWORD: process.env.DEMO_ADMIN_PASSWORD,
    DEMO_OPERATOR_PASSWORD: process.env.DEMO_OPERATOR_PASSWORD,
    DEMO_PATIENT_PASSWORD: process.env.DEMO_PATIENT_PASSWORD,
    DEMO_DOCTOR_PASSWORD: process.env.DEMO_DOCTOR_PASSWORD,
  };
  const originalServers = dns.getServers();

  try {
    Object.assign(process.env, validDemoEnvironment());
    process.env.MONGODB_DNS_SERVERS = "1.1.1.1,8.8.8.8";

    const config = getDemoSeedConfig();
    assert.equal(config.databaseName, "procare_demo");
    assert.deepEqual(dns.getServers(), ["1.1.1.1", "8.8.8.8"]);
  } finally {
    if (originalDns === undefined) delete process.env.MONGODB_DNS_SERVERS;
    else process.env.MONGODB_DNS_SERVERS = originalDns;
    for (const [key, value] of Object.entries(originalDemo)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    dns.setServers(originalServers);
  }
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
  const { db, collections } = createMemoryDb();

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
  assert.equal(summary.entities.homepageConfig.wouldCreate, 1);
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

test("apply creates deterministic homepage configuration with eligible selections", async () => {
  const { db, collections } = createMemoryDb();
  const now = new Date("2026-12-22T00:00:00.000Z");
  const summary = await seedDemoDatabase({
    db,
    auth: createFakeAuth(db),
    mode: "apply",
    adminEmail: "admin@demo.procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    now,
  });

  assert.equal(summary.entities.homepageConfig.created, 1);
  const homepageDocs = collections.get(HOMEPAGE_CONFIG_COLLECTION)?.documents ?? [];
  assert.equal(homepageDocs.length, 1);
  const config = homepageDocs[0] as Document;
  assert.equal(config._id, HOMEPAGE_CONFIG_ID);
  assert.equal(config.demoSeedKey, "s17:homepage-config:01");
  assert.ok(config.updatedBy);
  assert.ok(config.createdAt instanceof Date);
  assert.ok(config.updatedAt instanceof Date);

  const heroIds = config.heroDoctorIds as unknown[];
  const specialistIds = config.featuredSpecialistIds as unknown[];
  const facilityIds = config.featuredFacilityIds as unknown[];
  assert.equal(heroIds.length, 4);
  assert.equal(specialistIds.length, HOMEPAGE_LIMITS.featuredSpecialists);
  assert.equal(facilityIds.length, 3);
  assert.ok(heroIds.length <= HOMEPAGE_LIMITS.heroDoctors);
  assert.ok(facilityIds.length <= HOMEPAGE_LIMITS.featuredFacilities);

  // Featured specialists — ৬টি ভিন্ন specialty, curated ordering।
  const doctors = collections.get(DOCTOR_COLLECTION)?.documents ?? [];
  const doctorById = new Map(doctors.map((doctor) => [String(doctor._id), doctor]));
  const specialties = specialistIds.map((id) => String(doctorById.get(String(id))?.specialty));
  assert.equal(new Set(specialties).size, 6);
  assert.deepEqual(specialties, [
    "Cardiology",
    "Dermatology",
    "General Medicine",
    "Neurology",
    "Orthopedics",
    "Pediatrics",
  ]);
  // Hero doctors — প্রথম ৪ জন, একই curated ordering।
  assert.deepEqual(heroIds.map(String), specialistIds.slice(0, 4).map(String));

  // সব referenced doctor approved + verified; facility active।
  for (const id of specialistIds) {
    const doctor = doctorById.get(String(id));
    assert.equal(doctor?.verificationStatus, "approved");
    assert.equal(doctor?.verifiedBadge, true);
  }
  const facilities = collections.get(FACILITY_COLLECTION)?.documents ?? [];
  const facilityById = new Map(facilities.map((facility) => [String(facility._id), facility]));
  for (const id of facilityIds) {
    assert.equal(facilityById.get(String(id))?.status, "active");
  }

  // Deterministic IDs — একই seedKey থেকে একই ObjectId।
  assert.equal(
    String(heroIds[0]),
    String(createDeterministicObjectId("s17:doctor-profile:01")),
  );
});

test("apply creates professional fictional facility dataset with matching doctor clinics", async () => {
  const { db, collections } = createMemoryDb();
  const summary = await seedDemoDatabase({
    db,
    auth: createFakeAuth(db),
    mode: "apply",
    adminEmail: "admin@demo.procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    now: new Date("2026-12-22T00:00:00.000Z"),
  });

  assert.equal(summary.entities.facilities.created, 3);
  const facilities = collections.get(FACILITY_COLLECTION)?.documents ?? [];
  assert.equal(facilities.length, 3);
  const byName = new Map(facilities.map((facility) => [String(facility.name), facility]));

  const central = byName.get("ProCare Central Hospital");
  const everwell = byName.get("Everwell Medical Centre");
  const greenleaf = byName.get("Greenleaf Diagnostic & Specialist Centre");
  assert.ok(central && everwell && greenleaf);
  assert.equal(central.type, "hospital");
  assert.equal(everwell.type, "clinic");
  assert.equal(greenleaf.type, "diagnostic_center");
  assert.equal(central.city, "Dhaka");
  assert.match(String(central.address), /Dhanmondi/);
  assert.match(String(everwell.address), /Gulshan/);
  assert.match(String(greenleaf.address), /Uttara/);
  for (const facility of facilities) {
    assert.equal(facility.status, "active");
    assert.match(String(facility.description), /Fictional demonstration/i);
    assert.match(String(facility.description), /not a real healthcare facility/i);
    assert.equal(facility.phone, undefined);
    assert.equal(facility.email, undefined);
    assert.equal(facility.website, undefined);
  }

  // Deterministic IDs ও demoSeedKey অপরিবর্তিত।
  assert.equal(String(central._id), String(createDeterministicObjectId("s17:facility:01")));
  assert.equal(central.demoSeedKey, "s17:facility:01");
  assert.equal(String(greenleaf._id), String(createDeterministicObjectId("s17:facility:03")));

  // Doctor clinic labels নতুন facility নামের সাথে মেলে।
  const doctors = collections.get(DOCTOR_COLLECTION)?.documents ?? [];
  const clinicNames = new Set(facilities.map((facility) => String(facility.name)));
  for (const doctor of doctors) {
    assert.ok(clinicNames.has(String(doctor.clinic)));
  }
});

test("homepage configuration is idempotent and preserves manual customization", async () => {
  const { db, collections } = createMemoryDb();
  const input = {
    db,
    auth: createFakeAuth(db),
    mode: "apply" as const,
    adminEmail: "admin@demo.procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    now: new Date("2026-12-22T00:00:00.000Z"),
  };

  const first = await seedDemoDatabase(input);
  assert.equal(first.entities.homepageConfig.created, 1);
  const second = await seedDemoDatabase(input);
  assert.equal(second.entities.homepageConfig.existing, 1);
  assert.equal(second.entities.homepageConfig.created, 0);
  assert.equal(collections.get(HOMEPAGE_CONFIG_COLLECTION)?.documents.length, 1);

  // Manually customized configuration (demoSeedKey নেই) overwrite হয় না।
  const { db: manualDb } = createMemoryDb();
  const manualMemory = createMemoryCollection();
  manualMemory.documents.push({
    _id: HOMEPAGE_CONFIG_ID,
    heroDoctorIds: [],
    featuredSpecialistIds: [],
    featuredFacilityIds: [],
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const manualDbWithConfig = {
    collection(name: string) {
      if (name === HOMEPAGE_CONFIG_COLLECTION) return manualMemory.collection;
      return manualDb.collection(name);
    },
  } as unknown as Db;

  const manualSummary = await seedDemoDatabase({
    ...input,
    db: manualDbWithConfig,
    auth: createFakeAuth(manualDbWithConfig),
  });
  assert.equal(manualSummary.entities.homepageConfig.unavailable, 1);
  assert.equal(manualSummary.entities.homepageConfig.created, 0);
  assert.equal(manualMemory.documents.length, 1);
  assert.deepEqual(manualMemory.documents[0]?.heroDoctorIds, []);
});
