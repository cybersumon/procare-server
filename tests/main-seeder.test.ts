import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId, type Collection, type Db, type Document } from "mongodb";

import { parseMainSeedConfig } from "../src/config/env.js";
import {
  buildDemoSeedUsers,
  MAIN_OPERATOR_NAMES,
  MAIN_PATIENT_NAMES,
  MAIN_SEED_CONFIRMATION,
  seedDemoDatabase,
  type DemoAuthAdapter,
} from "../src/lib/demo-seeder.js";

function validMainEnvironment(): Record<string, string> {
  return {
    MONGODB_URI: "mongodb://localhost:27017/procare_db",
    MONGODB_DB_NAME: "procare_db",
    BETTER_AUTH_SECRET: "a".repeat(32),
    BETTER_AUTH_URL: "http://localhost:5000",
    ADMIN_EMAIL: "admin@procare.test",
    ADMIN_PASSWORD: "synthetic-admin-password",
    MAIN_SEED_OPERATOR_PASSWORD: "synthetic-operator-password",
    MAIN_SEED_PATIENT_PASSWORD: "synthetic-patient-password",
    MAIN_SEED_DOCTOR_PASSWORD: "synthetic-doctor-password",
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

test("main seed config requires exact procare_db target and rejects production", () => {
  const config = parseMainSeedConfig(validMainEnvironment());
  assert.equal(config.databaseName, "procare_db");
  assert.equal(config.adminEmail, "admin@procare.test");

  assert.throws(
    () => parseMainSeedConfig({ ...validMainEnvironment(), NODE_ENV: "production" }),
    /production/i,
  );
  assert.throws(
    () =>
      parseMainSeedConfig({
        ...validMainEnvironment(),
        MONGODB_URI: "mongodb://localhost:27017/procare_demo",
      }),
    /procare_db database path/i,
  );
  // URI path খালি থাকলেও MONGODB_DB_NAME exact procare_db হলে বৈধ।
  assert.equal(
    parseMainSeedConfig({
      ...validMainEnvironment(),
      MONGODB_URI: "mongodb://localhost:27017/",
    }).databaseName,
    "procare_db",
  );
  assert.throws(
    () =>
      parseMainSeedConfig({
        ...validMainEnvironment(),
        MONGODB_DB_NAME: "procare_demo",
      }),
    /MONGODB_DB_NAME/i,
  );
  assert.throws(
    () => parseMainSeedConfig({ ...validMainEnvironment(), MAIN_SEED_OPERATOR_PASSWORD: "short" }),
    /MAIN_SEED_OPERATOR_PASSWORD/i,
  );
  // Dry-run-এ password ছাড়াও config বৈধ।
  const dryRunEnvironment = { ...validMainEnvironment() };
  delete dryRunEnvironment.MAIN_SEED_OPERATOR_PASSWORD;
  delete dryRunEnvironment.MAIN_SEED_PATIENT_PASSWORD;
  delete dryRunEnvironment.MAIN_SEED_DOCTOR_PASSWORD;
  assert.equal(parseMainSeedConfig(dryRunEnvironment).operatorPassword, undefined);
});

test("main seed confirmation value is distinct from demo confirmation", () => {
  assert.equal(MAIN_SEED_CONFIRMATION, "I_CONFIRM_PROCARE_MAIN_DATABASE");
  assert.notEqual(MAIN_SEED_CONFIRMATION, "I_CONFIRM_PROCARE_DEMO_DATABASE");
});

test("main seed users skip admin and use meaningful names", () => {
  const users = buildDemoSeedUsers(
    "admin@procare.test",
    {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    {
      includeAdmin: false,
      operatorNames: MAIN_OPERATOR_NAMES,
      patientNames: MAIN_PATIENT_NAMES,
    },
  );

  assert.equal(users.length, 24);
  assert.equal(users.some((user) => user.role === "admin"), false);
  assert.deepEqual(
    users.filter((user) => user.role === "operator").map((user) => user.name),
    [...MAIN_OPERATOR_NAMES],
  );
  assert.deepEqual(
    users.filter((user) => user.role === "user").map((user) => user.name),
    [...MAIN_PATIENT_NAMES],
  );
  assert.equal(
    users.some((user) => /^Demo (Operator|Patient|Doctor)/.test(user.name)),
    false,
  );
});

test("main seed preserves existing admin and dry-run writes nothing", async () => {
  const { db, collections } = createMemoryDb();
  const existingAdminId = new ObjectId();
  await db.collection("user").insertOne({
    _id: existingAdminId,
    email: "admin@procare.test",
    name: "Existing Admin",
    role: "admin",
  });

  const summary = await seedDemoDatabase({
    db,
    mode: "dry-run",
    adminEmail: "admin@procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    includeAdmin: false,
    operatorNames: MAIN_OPERATOR_NAMES,
    patientNames: MAIN_PATIENT_NAMES,
    existingAdminId,
    now: new Date("2026-12-22T00:00:00.000Z"),
  });

  assert.equal(summary.entities.users.wouldCreate, 24);
  assert.equal(summary.entities.users.created, 0);
  assert.equal(
    [...collections.values()].reduce(
      (total, memory) => total + memory.getInsertCount(),
      0,
    ),
    1, // শুধু আগে থেকে রাখা existing admin
  );
});

test("main seed apply keeps existing admin untouched and creates meaningful accounts", async () => {
  const { db, collections } = createMemoryDb();
  const existingAdminId = new ObjectId();
  await db.collection("user").insertOne({
    _id: existingAdminId,
    email: "admin@procare.test",
    name: "Existing Admin",
    role: "admin",
  });

  const summary = await seedDemoDatabase({
    db,
    auth: createFakeAuth(db),
    mode: "apply",
    adminEmail: "admin@procare.test",
    passwords: {
      admin: "synthetic-admin-password",
      operator: "synthetic-operator-password",
      patient: "synthetic-patient-password",
      doctor: "synthetic-doctor-password",
    },
    includeAdmin: false,
    operatorNames: MAIN_OPERATOR_NAMES,
    patientNames: MAIN_PATIENT_NAMES,
    existingAdminId,
    now: new Date("2026-12-22T00:00:00.000Z"),
  });

  assert.equal(summary.entities.users.created, 24);
  const users = collections.get("user")?.documents ?? [];
  const admins = users.filter((user) => user.role === "admin");
  assert.equal(admins.length, 1);
  assert.equal(String(admins[0]?._id), String(existingAdminId));
  assert.equal(admins[0]?.name, "Existing Admin");
  assert.equal(
    users.some((user) => /^Demo (Operator|Patient|Doctor)/.test(String(user.name))),
    false,
  );
});
