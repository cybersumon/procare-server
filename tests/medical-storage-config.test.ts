import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { ObjectId, type Db } from "mongodb";

import {
  decryptSecret,
  encryptSecret,
  getMedicalConfigEncryptionKey,
  isSecretPersistenceAvailable,
  maskEncryptedSecret,
  maskSecret,
} from "../src/lib/medical-config-crypto.js";
import {
  MEDICAL_STORAGE_AUDIT_COLLECTION,
  MEDICAL_STORAGE_CONFIG_COLLECTION,
  UnsafeStorageEndpointError,
  serializeStorageConfig,
  storageConfigInputSchema,
  validateAwsEndpoint,
  validateAwsRegion,
  validateBucketName,
  validateR2Endpoint,
  type MedicalStorageConfigDocument,
} from "../src/lib/medical-storage-config.js";
import {
  S3CompatibleMedicalStorage,
  generateStorageKey,
  type MedicalStorage,
} from "../src/lib/medical-storage.js";
import {
  StorageConfigInUseError,
  StorageConfigValidationError,
  countDocumentsUsingConfig,
  createStorageConfig,
  deleteStorageConfig,
  getActiveStorage,
  getStorageUsage,
  resolveStorageForDocument,
  setDefaultStorageConfig,
  testStorageConnection,
  updateStorageConfig,
} from "../src/lib/medical-storage-service.js";
import {
  MEDICAL_DOCUMENT_COLLECTION,
  cleanupPendingMedicalDocumentDeletions,
  type MedicalDocumentDocument,
} from "../src/lib/medical-documents.js";
import medicalDocumentRoutes, {
  setMedicalDocumentAuthForTests,
  setMedicalDocumentConnectionForTests,
} from "../src/routes/medical-document.routes.js";
import { setMedicalDocumentRateLimitConsumerForTests } from "../src/lib/medical-document-rate-limit.js";
import { isTestDatabaseAvailable, openIsolatedTestDatabase } from "./helpers/test-db.js";

// ───────────────────────────────────────────────
// Test helpers
// ───────────────────────────────────────────────

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

function withEncryptionKey<T>(fn: () => T): T {
  const previous = process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = TEST_KEY;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
    else process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = previous;
  }
}

async function withEncryptionKeyAsync<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = TEST_KEY;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
    else process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = previous;
  }
}

interface MemoryDb {
  db: Db;
  docs: (name: string) => Record<string, unknown>[];
}

function createMemoryDb(): MemoryDb {
  const collections = new Map<string, Record<string, unknown>[]>();
  const docs = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };

  const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
    return Object.entries(filter).every(([key, value]) => {
      if (key === "$or" && Array.isArray(value)) {
        return value.some((clause) => matches(doc, clause as Record<string, unknown>));
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const operator = value as Record<string, unknown>;
        if ("$in" in operator) {
          return (operator.$in as unknown[]).some((item) => String(item) === String(doc[key]));
        }
        if ("$ne" in operator) return String(doc[key]) !== String(operator.$ne);
        if ("$gt" in operator) return (doc[key] as Date) > (operator.$gt as Date);
        if ("$lt" in operator) return (doc[key] as Date) < (operator.$lt as Date);
        if ("$exists" in operator) {
          const exists = key in doc && doc[key] !== undefined;
          return operator.$exists === true ? exists : !exists;
        }
      }
      return String(doc[key]) === String(value);
    });
  };

  const collection = (name: string) => ({
    findOne: async (filter: Record<string, unknown>) => {
      const found = docs(name).find((doc) => matches(doc, filter));
      return found ? { ...found } : null;
    },
    find: (filter: Record<string, unknown> = {}) => {
      const chain = {
        sort: () => chain,
        skip: () => chain,
        limit: () => chain,
        toArray: async () => docs(name).filter((doc) => matches(doc, filter)).map((doc) => ({ ...doc })),
      };
      return chain;
    },
    insertOne: async (doc: Record<string, unknown>) => {
      docs(name).push({ ...doc });
      return { acknowledged: true, insertedId: doc._id };
    },
    updateOne: async (
      filter: Record<string, unknown>,
      update: Record<string, Record<string, unknown>>,
    ) => {
      const index = docs(name).findIndex((doc) => matches(doc, filter));
      if (index === -1) return { matchedCount: 0, modifiedCount: 0 };
      const next: Record<string, unknown> = { ...docs(name)[index], ...(update.$set ?? {}) };
      for (const [key, delta] of Object.entries(update.$inc ?? {})) {
        next[key] = Number(next[key] ?? 0) + Number(delta);
      }
      docs(name)[index] = next;
      return { matchedCount: 1, modifiedCount: 1 };
    },
    updateMany: async (
      filter: Record<string, unknown>,
      update: Record<string, Record<string, unknown>>,
    ) => {
      let modifiedCount = 0;
      docs(name).forEach((doc, index) => {
        if (matches(doc, filter)) {
          docs(name)[index] = { ...doc, ...(update.$set ?? {}) };
          modifiedCount += 1;
        }
      });
      return { matchedCount: modifiedCount, modifiedCount };
    },
    findOneAndUpdate: async (
      filter: Record<string, unknown>,
      update: Record<string, unknown> | Record<string, unknown>[],
    ) => {
      const index = docs(name).findIndex((doc) => matches(doc, filter));
      if (index === -1) {
        if (Array.isArray(update)) {
          const created: Record<string, unknown> = { _id: new ObjectId(), ...filter };
          docs(name).push(created);
          return { ...created };
        }
        return null;
      }
      const set = Array.isArray(update) ? {} : ((update.$set as Record<string, unknown>) ?? {});
      docs(name)[index] = { ...docs(name)[index], ...set };
      return { ...docs(name)[index] };
    },
    deleteOne: async (filter: Record<string, unknown>) => {
      const index = docs(name).findIndex((doc) => matches(doc, filter));
      if (index === -1) return { deletedCount: 0 };
      docs(name).splice(index, 1);
      return { deletedCount: 1 };
    },
    countDocuments: async (filter: Record<string, unknown> = {}) =>
      docs(name).filter((doc) => matches(doc, filter)).length,
    aggregate: (pipeline: Record<string, unknown>[]) => ({
      toArray: async () => {
        const match = pipeline.find((stage) => "$match" in stage)?.$match as
          | Record<string, unknown>
          | undefined;
        const rows = docs(name).filter((doc) => (match ? matches(doc, match) : true));
        const grouped = new Map<string, { documents: number; bytes: number }>();
        for (const row of rows) {
          const key = String(row.storageProvider ?? "unknown");
          const current = grouped.get(key) ?? { documents: 0, bytes: 0 };
          current.documents += 1;
          current.bytes += Number(row.sizeBytes ?? 0);
          grouped.set(key, current);
        }
        return Array.from(grouped.entries()).map(([key, value]) => ({
          _id: key,
          documents: value.documents,
          bytes: value.bytes,
        }));
      },
    }),
    createIndex: async () => "index",
  });

  return { db: { collection } as unknown as Db, docs };
}

function createMemoryStorage(): MedicalStorage & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    provider: "local",
    objects,
    put: async (key, data) => {
      objects.set(key, data);
      return { key, size: data.length };
    },
    getStream: async (key) => {
      const data = objects.get(key);
      if (!data) throw new Error("missing");
      const { Readable } = await import("node:stream");
      return Readable.from(data);
    },
    getBuffer: async (key) => {
      const data = objects.get(key);
      if (!data) throw new Error("missing");
      return data;
    },
    delete: async (key) => {
      objects.delete(key);
    },
    exists: async (key) => objects.has(key),
    healthCheck: async () => ({ ok: true }),
  };
}

// ───────────────────────────────────────────────
// Credential encryption
// ───────────────────────────────────────────────

test("credential encryption round-trips and rejects tampering", () => {
  withEncryptionKey(() => {
    const plaintext = "AKIAIOSFODNN7EXAMPLE";
    const encrypted = encryptSecret(plaintext);
    assert.notEqual(encrypted, plaintext);
    assert.match(encrypted, /^v1:/);
    assert.equal(decryptSecret(encrypted), plaintext);

    // Tampered ciphertext ব্যর্থ হয় (authenticated encryption)।
    const parts = encrypted.split(":");
    const tampered = [parts[0], parts[1], parts[2], Buffer.from("tampered").toString("base64")].join(":");
    assert.throws(() => decryptSecret(tampered));
  });
});

test("missing encryption key disables secret persistence and never stores plaintext", () => {
  const previous = process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  delete process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  try {
    assert.equal(getMedicalConfigEncryptionKey(), null);
    assert.equal(isSecretPersistenceAvailable(), false);
    assert.throws(() => encryptSecret("secret"));
  } finally {
    if (previous !== undefined) process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = previous;
  }
});

test("secret masking never reveals the full credential", () => {
  assert.equal(maskSecret("AKIAIOSFODNN7EXAMPLE"), "••••MPLE");
  assert.equal(maskSecret("abc"), "••••");
  assert.equal(maskSecret(""), null);
  assert.equal(maskSecret(null), null);

  withEncryptionKey(() => {
    const encrypted = encryptSecret("AKIAIOSFODNN7EXAMPLE");
    assert.equal(maskEncryptedSecret(encrypted), "••••MPLE");
  });
});

// ───────────────────────────────────────────────
// SSRF protection
// ───────────────────────────────────────────────

test("AWS endpoint validation accepts only amazonaws.com HTTPS endpoints", () => {
  assert.equal(
    validateAwsEndpoint("https://s3.ap-southeast-1.amazonaws.com"),
    "https://s3.ap-southeast-1.amazonaws.com",
  );
  assert.equal(
    validateAwsEndpoint("https://s3.us-east-1.amazonaws.com/"),
    "https://s3.us-east-1.amazonaws.com",
  );
  assert.equal(validateAwsEndpoint(null), null);

  // SSRF চেষ্টা প্রত্যাখ্যাত।
  assert.throws(() => validateAwsEndpoint("http://169.254.169.254/latest/meta-data"), UnsafeStorageEndpointError);
  assert.throws(() => validateAwsEndpoint("https://evil.example.com"), UnsafeStorageEndpointError);
  assert.throws(() => validateAwsEndpoint("https://s3.amazonaws.com.evil.com"), UnsafeStorageEndpointError);
  assert.throws(() => validateAwsEndpoint("http://s3.us-east-1.amazonaws.com"), UnsafeStorageEndpointError);
});

test("R2 endpoint validation binds the endpoint to the account ID", () => {
  const accountId = "a".repeat(32);
  assert.equal(
    validateR2Endpoint(undefined, accountId),
    `https://${accountId}.r2.cloudflarestorage.com`,
  );
  assert.equal(
    validateR2Endpoint(`https://${accountId}.r2.cloudflarestorage.com`, accountId),
    `https://${accountId}.r2.cloudflarestorage.com`,
  );

  assert.throws(() => validateR2Endpoint(undefined, "short"), UnsafeStorageEndpointError);
  assert.throws(
    () => validateR2Endpoint("https://other.r2.cloudflarestorage.com", accountId),
    UnsafeStorageEndpointError,
  );
  assert.throws(
    () => validateR2Endpoint("https://evil.example.com", accountId),
    UnsafeStorageEndpointError,
  );
});

test("bucket and region validation reject unsafe values", () => {
  assert.equal(validateBucketName("procare-medical-docs"), "procare-medical-docs");
  assert.throws(() => validateBucketName("ab"), UnsafeStorageEndpointError);
  assert.throws(() => validateBucketName("UPPERCASE"), UnsafeStorageEndpointError);
  assert.throws(() => validateBucketName("bucket/../evil"), UnsafeStorageEndpointError);

  assert.equal(validateAwsRegion("ap-southeast-1"), "ap-southeast-1");
  assert.throws(() => validateAwsRegion("not-a-region"), UnsafeStorageEndpointError);
});

// ───────────────────────────────────────────────
// Configuration schemas
// ───────────────────────────────────────────────

test("storage configuration schemas validate provider-specific fields", () => {
  assert.equal(
    storageConfigInputSchema.safeParse({
      provider: "local",
      label: "Local disk",
      localDir: "/var/procare/medical",
    }).success,
    true,
  );

  assert.equal(
    storageConfigInputSchema.safeParse({
      provider: "s3",
      label: "AWS S3",
      bucket: "procare-medical-docs",
      region: "ap-southeast-1",
      endpoint: "https://s3.ap-southeast-1.amazonaws.com",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "secret",
      sse: "AES256",
    }).success,
    true,
  );

  assert.equal(
    storageConfigInputSchema.safeParse({
      provider: "r2",
      label: "Cloudflare R2",
      accountId: "a".repeat(32),
      bucket: "procare-medical-docs",
      accessKeyId: "r2-access-key",
      secretAccessKey: "r2-secret",
      sse: "AES256",
    }).success,
    true,
  );

  // R2 aws:kms সমর্থন করে না।
  assert.equal(
    storageConfigInputSchema.safeParse({
      provider: "r2",
      label: "Cloudflare R2",
      accountId: "a".repeat(32),
      bucket: "procare-medical-docs",
      sse: "aws:kms",
    }).success,
    false,
  );

  // Unknown provider প্রত্যাখ্যাত।
  assert.equal(
    storageConfigInputSchema.safeParse({ provider: "gcs", label: "GCS" }).success,
    false,
  );
});

test("serializer never exposes stored credentials", () => {
  withEncryptionKey(() => {
    const doc: MedicalStorageConfigDocument = {
      _id: new ObjectId(),
      provider: "s3",
      label: "AWS S3",
      isDefault: true,
      enabled: true,
      localDir: null,
      bucket: "procare-medical-docs",
      region: "ap-southeast-1",
      endpoint: "https://s3.ap-southeast-1.amazonaws.com",
      accountId: null,
      forcePathStyle: false,
      sse: "AES256",
      kmsKeyId: null,
      accessKeyIdEncrypted: encryptSecret("AKIAIOSFODNN7EXAMPLE"),
      secretAccessKeyEncrypted: encryptSecret("super-secret-value"),
      lastTestedAt: null,
      lastTestStatus: "untested",
      lastTestMessage: null,
      createdBy: null,
      updatedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const serialized = serializeStorageConfig(doc);
    const json = JSON.stringify(serialized);
    assert.equal(json.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(json.includes("super-secret-value"), false);
    assert.equal("accessKeyIdEncrypted" in serialized, false);
    assert.equal("secretAccessKeyEncrypted" in serialized, false);
    assert.equal(serialized.hasAccessKeyId, true);
    assert.equal(serialized.accessKeyIdMasked, "••••MPLE");
  });
});

// ───────────────────────────────────────────────
// SDK request construction (mocked client)
// ───────────────────────────────────────────────

test("S3 storage builds SDK commands with private bucket and SSE options", async () => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const fakeClient = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "GetObjectCommand") {
        return { Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } };
      }
      return {};
    },
  };

  const storage = new S3CompatibleMedicalStorage({
    provider: "s3",
    bucket: "procare-medical-docs",
    region: "ap-southeast-1",
    endpoint: "https://s3.ap-southeast-1.amazonaws.com",
    sse: "aws:kms",
    kmsKeyId: "arn:aws:kms:ap-southeast-1:123:key/abc",
    client: fakeClient as never,
  });

  const key = generateStorageKey();
  await storage.put(key, Buffer.from("data"), "application/pdf");
  assert.equal(sent[0]?.name, "PutObjectCommand");
  assert.equal(sent[0]?.input.Bucket, "procare-medical-docs");
  assert.equal(sent[0]?.input.Key, key);
  assert.equal(sent[0]?.input.ServerSideEncryption, "aws:kms");
  assert.equal(sent[0]?.input.SSEKMSKeyId, "arn:aws:kms:ap-southeast-1:123:key/abc");

  const buffer = await storage.getBuffer(key);
  assert.deepEqual(buffer, Buffer.from([1, 2, 3]));
  assert.equal(sent[1]?.name, "GetObjectCommand");

  await storage.delete(key);
  assert.equal(sent[2]?.name, "DeleteObjectCommand");

  await storage.exists(key);
  assert.equal(sent[3]?.name, "HeadObjectCommand");

  const health = await storage.healthCheck();
  assert.equal(health.ok, true);
  assert.equal(sent[4]?.name, "HeadBucketCommand");
});

test("R2 storage uses region auto, path-style and AES256 only", async () => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const fakeClient = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return {};
    },
  };

  const storage = new S3CompatibleMedicalStorage({
    provider: "r2",
    bucket: "procare-medical-docs",
    region: "auto",
    endpoint: `https://${"a".repeat(32)}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    sse: "AES256",
    client: fakeClient as never,
  });

  assert.equal(storage.provider, "r2");
  await storage.put(generateStorageKey(), Buffer.from("data"), "application/pdf");
  assert.equal(sent[0]?.input.ServerSideEncryption, "AES256");
  assert.equal(sent[0]?.input.SSEKMSKeyId, undefined);
});

test("S3 storage rejects invalid storage keys before calling the SDK", async () => {
  const fakeClient = { send: async () => ({}) };
  const storage = new S3CompatibleMedicalStorage({
    provider: "s3",
    bucket: "procare-medical-docs",
    region: "ap-southeast-1",
    client: fakeClient as never,
  });

  await assert.rejects(() => storage.put("../../etc/passwd", Buffer.from("x"), "application/pdf"));
  await assert.rejects(() => storage.getBuffer("not-a-uuid"));
});

// ───────────────────────────────────────────────
// Connection testing
// ───────────────────────────────────────────────

test("connection test writes, reads, verifies integrity and deletes a synthetic object", async () => {
  const storage = createMemoryStorage();
  const result = await testStorageConnection(storage);

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.steps.map((step) => step.step),
    ["write", "read", "integrity", "delete"],
  );
  // Cleanup — কোনো test object থেকে যায় না।
  assert.equal(storage.objects.size, 0);
});

test("connection test reports failure and still attempts cleanup", async () => {
  const storage = createMemoryStorage();
  storage.getBuffer = async () => {
    throw new Error("read failed");
  };

  const result = await testStorageConnection(storage);
  assert.equal(result.ok, false);
  assert.equal(result.steps.find((step) => step.step === "read")?.ok, false);
  // Write সফল হয়েছিল, তাই delete চেষ্টা হয়েছে।
  assert.equal(result.steps.find((step) => step.step === "delete")?.ok, true);
  assert.equal(storage.objects.size, 0);
});

test("connection test detects content integrity mismatch", async () => {
  const storage = createMemoryStorage();
  storage.getBuffer = async () => Buffer.from("different content");

  const result = await testStorageConnection(storage);
  assert.equal(result.ok, false);
  assert.equal(result.steps.find((step) => step.step === "integrity")?.ok, false);
  assert.equal(storage.objects.size, 0);
});

// ───────────────────────────────────────────────
// Configuration CRUD + provider switching
// ───────────────────────────────────────────────

test("creating a configuration encrypts credentials and never stores plaintext", async () => {
  await withEncryptionKeyAsync(async () => {
    const memory = createMemoryDb();
    const actorId = new ObjectId();

    const created = await createStorageConfig(
      memory.db,
      {
        provider: "s3",
        label: "AWS S3",
        enabled: true,
        isDefault: false,
        bucket: "procare-medical-docs",
        region: "ap-southeast-1",
        endpoint: "https://s3.ap-southeast-1.amazonaws.com",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "super-secret-value",
        forcePathStyle: false,
        sse: "AES256",
      },
      actorId,
    );

    assert.equal(created.provider, "s3");
    assert.notEqual(created.accessKeyIdEncrypted, "AKIAIOSFODNN7EXAMPLE");
    assert.notEqual(created.secretAccessKeyEncrypted, "super-secret-value");
    assert.match(created.accessKeyIdEncrypted ?? "", /^v1:/);

    // Audit record-এ কোনো secret নেই।
    const audit = memory.docs(MEDICAL_STORAGE_AUDIT_COLLECTION);
    assert.equal(audit.length, 1);
    assert.equal(JSON.stringify(audit).includes("super-secret-value"), false);
  });
});

test("creating a configuration with credentials fails when the encryption key is missing", async () => {
  const previous = process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  delete process.env.MEDICAL_CONFIG_ENCRYPTION_KEY;
  try {
    const memory = createMemoryDb();
    await assert.rejects(
      () =>
        createStorageConfig(
          memory.db,
          {
            provider: "s3",
            label: "AWS S3",
            enabled: true,
            isDefault: false,
            bucket: "procare-medical-docs",
            region: "ap-southeast-1",
            endpoint: "https://s3.ap-southeast-1.amazonaws.com",
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: "super-secret-value",
            forcePathStyle: false,
          },
          null,
        ),
      StorageConfigValidationError,
    );
    assert.equal(memory.docs(MEDICAL_STORAGE_CONFIG_COLLECTION).length, 0);
  } finally {
    if (previous !== undefined) process.env.MEDICAL_CONFIG_ENCRYPTION_KEY = previous;
  }
});

test("provider switching keeps existing documents resolvable through their own configuration", async () => {
  await withEncryptionKeyAsync(async () => {
    const memory = createMemoryDb();
    const actorId = new ObjectId();

    const localConfig = await createStorageConfig(
      memory.db,
      { provider: "local", label: "Local disk", enabled: true, isDefault: true, localDir: "/var/procare/medical" },
      actorId,
    );
    const s3Config = await createStorageConfig(
      memory.db,
      {
        provider: "s3",
        label: "AWS S3",
        enabled: true,
        isDefault: false,
        bucket: "procare-medical-docs",
        region: "ap-southeast-1",
        endpoint: "https://s3.ap-southeast-1.amazonaws.com",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "super-secret-value",
        forcePathStyle: false,
      },
      actorId,
    );

    // Local configuration দিয়ে তৈরি একটি document।
    const document: MedicalDocumentDocument = {
      _id: new ObjectId(),
      patientId: new ObjectId(),
      appointmentId: null,
      consultationId: null,
      uploadedBy: new ObjectId(),
      uploadedByRole: "user",
      title: "Old report",
      originalFilename: "old.pdf",
      storageKey: generateStorageKey(),
      storageProvider: "local",
      storageConfigId: localConfig._id,
      mimeType: "application/pdf",
      sizeBytes: 100,
      sha256: "a".repeat(64),
      category: "laboratory_report",
      description: null,
      scanStatus: "clean",
      scanDetail: null,
      status: "active",
      deletedAt: null,
      deletedBy: null,
      deletionReason: null,
      storageDeletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    memory.docs(MEDICAL_DOCUMENT_COLLECTION).push(document as unknown as Record<string, unknown>);

    // Default provider S3-এ বদলাই।
    await setDefaultStorageConfig(memory.db, s3Config._id, actorId);
    const active = await getActiveStorage(memory.db);
    assert.equal(active.configId?.toString(), s3Config._id.toString());

    // পুরোনো document এখনো তার নিজের local configuration দিয়ে resolve হয়।
    const resolved = await resolveStorageForDocument(memory.db, document);
    assert.equal(resolved.provider, "local");

    // Local configuration এখনো document দ্বারা referenced — delete প্রত্যাখ্যাত।
    assert.equal(await countDocumentsUsingConfig(memory.db, localConfig._id), 1);
    await assert.rejects(() => deleteStorageConfig(memory.db, localConfig._id, actorId), StorageConfigInUseError);
  });
});

test("default configuration cannot be deleted and disabled configuration cannot become default", async () => {
  await withEncryptionKeyAsync(async () => {
    const memory = createMemoryDb();
    const actorId = new ObjectId();

    const localConfig = await createStorageConfig(
      memory.db,
      { provider: "local", label: "Local disk", enabled: true, isDefault: true, localDir: "/var/procare/medical" },
      actorId,
    );
    const disabled = await createStorageConfig(
      memory.db,
      { provider: "local", label: "Disabled disk", enabled: false, isDefault: false, localDir: "/var/procare/other" },
      actorId,
    );

    await assert.rejects(
      () => deleteStorageConfig(memory.db, localConfig._id, actorId),
      StorageConfigValidationError,
    );
    await assert.rejects(
      () => setDefaultStorageConfig(memory.db, disabled._id, actorId),
      StorageConfigValidationError,
    );
  });
});

test("updating a configuration replaces credentials without exposing the old value", async () => {
  await withEncryptionKeyAsync(async () => {
    const memory = createMemoryDb();
    const actorId = new ObjectId();
    const created = await createStorageConfig(
      memory.db,
      {
        provider: "s3",
        label: "AWS S3",
        enabled: true,
        isDefault: false,
        bucket: "procare-medical-docs",
        region: "ap-southeast-1",
        endpoint: "https://s3.ap-southeast-1.amazonaws.com",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "old-secret",
        forcePathStyle: false,
      },
      actorId,
    );

    const updated = await updateStorageConfig(
      memory.db,
      created._id,
      { secretAccessKey: "new-secret" },
      actorId,
    );
    assert.notEqual(updated.secretAccessKeyEncrypted, created.secretAccessKeyEncrypted);
    assert.equal(JSON.stringify(serializeStorageConfig(updated)).includes("new-secret"), false);
  });
});

test("storage usage aggregates real document data by provider", async () => {
  const memory = createMemoryDb();
  memory.docs(MEDICAL_DOCUMENT_COLLECTION).push(
    { _id: new ObjectId(), storageProvider: "local", sizeBytes: 100, status: "active" },
    { _id: new ObjectId(), storageProvider: "local", sizeBytes: 200, status: "active" },
    { _id: new ObjectId(), storageProvider: "s3", sizeBytes: 300, status: "active" },
    { _id: new ObjectId(), storageProvider: "s3", sizeBytes: 999, status: "deleted" },
  );

  const usage = await getStorageUsage(memory.db);
  assert.equal(usage.totalDocuments, 3);
  assert.equal(usage.totalBytes, 600);
  assert.equal(usage.byProvider.find((row) => row.provider === "local")?.bytes, 300);
  assert.equal(usage.byProvider.find((row) => row.provider === "s3")?.bytes, 300);
});

// ───────────────────────────────────────────────
// Scheduled cleanup idempotency + multi-instance claim
// ───────────────────────────────────────────────

test("cleanup claims documents atomically so two instances do not process the same document", async () => {
  const memory = createMemoryDb();
  const storage = createMemoryStorage();
  const patientId = new ObjectId();
  const key = generateStorageKey();
  storage.objects.set(key, Buffer.from("data"));

  memory.docs(MEDICAL_DOCUMENT_COLLECTION).push({
    _id: new ObjectId(),
    patientId,
    storageKey: key,
    sizeBytes: 100,
    status: "pending_deletion",
    storageDeletedAt: null,
    cleanupClaimedAt: null,
  });

  // প্রথম instance claim করে ও মোছে।
  const first = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(first.deleted, 1);
  assert.equal(storage.objects.size, 0);

  // দ্বিতীয় instance-এর জন্য কিছুই বাকি নেই।
  const second = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(second.processed, 0);
  assert.equal(second.deleted, 0);
});

test("cleanup releases the claim on failure so a later cycle retries", async () => {
  const memory = createMemoryDb();
  const storage = createMemoryStorage();
  const patientId = new ObjectId();
  const key = generateStorageKey();
  storage.objects.set(key, Buffer.from("data"));

  memory.docs(MEDICAL_DOCUMENT_COLLECTION).push({
    _id: new ObjectId(),
    patientId,
    storageKey: key,
    sizeBytes: 100,
    status: "pending_deletion",
    storageDeletedAt: null,
    cleanupClaimedAt: null,
  });

  const originalDelete = storage.delete;
  storage.delete = async () => {
    throw new Error("storage down");
  };

  const failed = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(failed.failed, 1);
  assert.equal(failed.deleted, 0);
  // Claim ছেড়ে দেওয়া হয়েছে।
  assert.equal(memory.docs(MEDICAL_DOCUMENT_COLLECTION)[0]?.cleanupClaimedAt, null);

  storage.delete = originalDelete;
  const retried = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(retried.deleted, 1);
  assert.equal(storage.objects.size, 0);
});

// ───────────────────────────────────────────────
// Admin route authorization
// ───────────────────────────────────────────────

async function startAdminServer(
  context: { after: (fn: () => Promise<void>) => void },
  options: { role: "admin" | "user" | "doctor"; issuedAt?: number },
) {
  const memory = createMemoryDb();
  setMedicalDocumentConnectionForTests(async () => ({ db: memory.db }));
  // Test-এ rate limit consumer inject — real Mongo connection ছোঁয়া হয় না।
  setMedicalDocumentRateLimitConsumerForTests(async () => ({
    allowed: true,
    retryAfterSeconds: 1,
  }));
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: new ObjectId().toHexString(),
      email: `${options.role}@demo.test`,
      role: options.role,
      accountStatus: "active",
      issuedAt: options.issuedAt,
    };
    next();
  });

  const appInstance = express();
  appInstance.use(express.json());
  appInstance.use("/api/medical-documents", medicalDocumentRoutes);
  const server = appInstance.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    setMedicalDocumentConnectionForTests(null);
    setMedicalDocumentAuthForTests(null);
    setMedicalDocumentRateLimitConsumerForTests(null);
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { baseUrl: `http://127.0.0.1:${address.port}`, memory };
}

test("non-admin users cannot access storage configuration endpoints", async (context) => {
  const { baseUrl } = await startAdminServer(context, { role: "user" });

  const overview = await fetch(`${baseUrl}/api/medical-documents/admin/storage`);
  assert.equal(overview.status, 403);

  const create = await fetch(`${baseUrl}/api/medical-documents/admin/storage/configs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "local",
      label: "Local disk",
      localDir: "/var/procare/medical",
    }),
  });
  assert.equal(create.status, 403);
});

test("admin storage changes require recent authentication", async (context) => {
  const { baseUrl } = await startAdminServer(context, {
    role: "admin",
    issuedAt: Math.floor(Date.now() / 1000) - 60 * 60,
  });

  const create = await fetch(`${baseUrl}/api/medical-documents/admin/storage/configs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "local",
      label: "Local disk",
      localDir: "/var/procare/medical",
    }),
  });
  assert.equal(create.status, 403);
  const body = (await create.json()) as { message: string };
  assert.match(body.message, /Recent authentication/);
});

test("admin can create a configuration with recent authentication and secrets stay masked", async (context) => {
  await withEncryptionKeyAsync(async () => {
    const { baseUrl } = await startAdminServer(context, {
      role: "admin",
      issuedAt: Math.floor(Date.now() / 1000),
    });

    const create = await fetch(`${baseUrl}/api/medical-documents/admin/storage/configs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "s3",
        label: "AWS S3",
        bucket: "procare-medical-docs",
        region: "ap-southeast-1",
        endpoint: "https://s3.ap-southeast-1.amazonaws.com",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "super-secret-value",
      }),
    });
    assert.equal(create.status, 201);
    const payload = (await create.json()) as { data: Record<string, unknown> };
    const json = JSON.stringify(payload);
    assert.equal(json.includes("super-secret-value"), false);
    assert.equal(json.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(payload.data.hasSecretAccessKey, true);
  });
});

test("admin storage policy is enforced on upload", async (context) => {
  const { baseUrl, memory } = await startAdminServer(context, {
    role: "user",
    issuedAt: Math.floor(Date.now() / 1000),
  });

  // Policy: 10 bytes — একটি PDF (73 bytes) প্রত্যাখ্যাত হবে।
  memory.docs("medical_storage_policy").push({
    _id: "default",
    maxFileBytes: 10,
    maxPatientBytes: 10,
  });

  const response = await fetch(`${baseUrl}/api/medical-documents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "X-Document-Title": "Too large",
      "X-Document-Category": "laboratory_report",
      "X-Document-Filename": "big.pdf",
    },
    body: new Uint8Array(Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64, 0x20)])),
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { message: string };
  assert.match(body.message, /maximum allowed size/);
});

test("admin storage overview reports real ClamAV connection status", async (context) => {
  const { baseUrl } = await startAdminServer(context, {
    role: "admin",
    issuedAt: Math.floor(Date.now() / 1000),
  });

  const response = await fetch(`${baseUrl}/api/medical-documents/admin/storage`);
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {
    data: { scannerHealth: { provider: string; configured: boolean; reachable: boolean } };
  };
  // কোনো clamd service নেই — configured false, reachable false (কোনো অনুমান নয়)।
  assert.equal(payload.data.scannerHealth.reachable, false);
  assert.equal(typeof payload.data.scannerHealth.configured, "boolean");
});

test("admin configuration creation rejects SSRF endpoints", async (context) => {
  const { baseUrl } = await startAdminServer(context, {
    role: "admin",
    issuedAt: Math.floor(Date.now() / 1000),
  });

  const create = await fetch(`${baseUrl}/api/medical-documents/admin/storage/configs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "s3",
      label: "Evil S3",
      bucket: "procare-medical-docs",
      region: "ap-southeast-1",
      endpoint: "http://169.254.169.254/latest/meta-data",
    }),
  });
  assert.equal(create.status, 400);
});

// ───────────────────────────────────────────────
// Isolated database integration
// ───────────────────────────────────────────────

const hasDatabase = isTestDatabaseAvailable();

test(
  "isolated database: storage configuration persists and provider switching keeps documents resolvable",
  { skip: hasDatabase ? false : "MongoDB test database is not configured" },
  async (context) => {
    const handle = await openIsolatedTestDatabase();
    context.after(async () => {
      await handle.cleanup();
    });

    await withEncryptionKeyAsync(async () => {
      const { ensureStorageConfigIndexes, resetStorageConfigIndexesForTests } = await import(
        "../src/lib/medical-storage-config.js"
      );
      resetStorageConfigIndexesForTests();
      await ensureStorageConfigIndexes(handle.db);

      const actorId = new ObjectId();
      const localConfig = await createStorageConfig(
        handle.db,
        { provider: "local", label: "Local disk", enabled: true, isDefault: true, localDir: "/var/procare/medical" },
        actorId,
      );
      const r2Config = await createStorageConfig(
        handle.db,
        {
          provider: "r2",
          label: "Cloudflare R2",
          enabled: true,
          isDefault: false,
          accountId: "a".repeat(32),
          bucket: "procare-medical-docs",
          accessKeyId: "r2-access-key",
          secretAccessKey: "r2-secret",
          sse: "AES256",
        },
        actorId,
      );

      assert.equal(r2Config.region, "auto");
      assert.equal(r2Config.endpoint, `https://${"a".repeat(32)}.r2.cloudflarestorage.com`);

      await setDefaultStorageConfig(handle.db, r2Config._id, actorId);
      const active = await getActiveStorage(handle.db);
      assert.equal(active.configId?.toString(), r2Config._id.toString());

      // পুরোনো local configuration এখনো DB-তে আছে।
      const stored = await handle.db
        .collection(MEDICAL_STORAGE_CONFIG_COLLECTION)
        .findOne({ _id: localConfig._id });
      assert.equal(stored?.provider, "local");
    });
  },
);
