import assert from "node:assert/strict";
import { once } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import express from "express";
import { ObjectId, type Db } from "mongodb";

import {
  InvalidMedicalFileError,
  MEDICAL_DOCUMENT_AUDIT_COLLECTION,
  MEDICAL_DOCUMENT_COLLECTION,
  MEDICAL_DOCUMENT_SHARE_COLLECTION,
  cleanupPendingMedicalDocumentDeletions,
  detectSignatureMimeType,
  extractExtension,
  isDangerousContent,
  medicalDocumentListQuerySchema,
  medicalDocumentMetadataSchema,
  medicalDocumentShareSchema,
  medicalDocumentUpdateSchema,
  serializeMedicalDocument,
  serializeMedicalDocumentAudit,
  serializeMedicalDocumentShare,
  validateFilename,
  validateMedicalFile,
  type MedicalDocumentDocument,
} from "../src/lib/medical-documents.js";
import {
  MedicalStorageConfigError,
  generateStorageKey,
  isValidStorageKey,
  setMedicalStorageForTests,
  type MedicalStorage,
} from "../src/lib/medical-storage.js";
import { setMalwareScannerForTests, type MalwareScanner } from "../src/lib/medical-scanner.js";
import medicalDocumentRoutes, {
  setMedicalDocumentAuthForTests,
  setMedicalDocumentConnectionForTests,
} from "../src/routes/medical-document.routes.js";
import { setMedicalDocumentRateLimitConsumerForTests } from "../src/lib/medical-document-rate-limit.js";
import { isTestDatabaseAvailable, openIsolatedTestDatabase } from "./helpers/test-db.js";

// ───────────────────────────────────────────────
// Fixtures
// ───────────────────────────────────────────────

const PDF_BYTES = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64, 0x20)]);
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 0x00),
]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x00)]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP"),
  Buffer.alloc(64, 0x00),
]);

// ───────────────────────────────────────────────
// Unit tests
// ───────────────────────────────────────────────

test("signature detection recognises PDF, JPEG, PNG and WebP only", () => {
  assert.equal(detectSignatureMimeType(PDF_BYTES), "application/pdf");
  assert.equal(detectSignatureMimeType(JPEG_BYTES), "image/jpeg");
  assert.equal(detectSignatureMimeType(PNG_BYTES), "image/png");
  assert.equal(detectSignatureMimeType(WEBP_BYTES), "image/webp");
  assert.equal(detectSignatureMimeType(Buffer.from("plain text")), null);
  assert.equal(detectSignatureMimeType(Buffer.alloc(0)), null);
});

test("dangerous content is rejected: executables, archives, HTML and SVG", () => {
  assert.equal(isDangerousContent(Buffer.from("MZ\x90\x00")), true);
  assert.equal(isDangerousContent(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), true);
  assert.equal(isDangerousContent(Buffer.from([0x50, 0x4b, 0x03, 0x04])), true);
  assert.equal(isDangerousContent(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])), true);
  assert.equal(isDangerousContent(Buffer.from([0x1f, 0x8b, 0x08, 0x00])), true);
  assert.equal(isDangerousContent(Buffer.from("<!DOCTYPE html><html>")), true);
  assert.equal(isDangerousContent(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'>")), true);
  assert.equal(isDangerousContent(PDF_BYTES), false);
});

test("filename validation blocks traversal, separators and control characters", () => {
  assert.equal(validateFilename("report.pdf"), "report.pdf");
  assert.throws(() => validateFilename(""), InvalidMedicalFileError);
  assert.throws(() => validateFilename(".."), InvalidMedicalFileError);
  assert.throws(() => validateFilename("."), InvalidMedicalFileError);
  assert.throws(() => validateFilename("../../etc/passwd"), InvalidMedicalFileError);
  assert.throws(() => validateFilename("a\\b.pdf"), InvalidMedicalFileError);
  assert.throws(() => validateFilename("a\nb.pdf"), InvalidMedicalFileError);
  assert.throws(() => validateFilename("a".repeat(201)), InvalidMedicalFileError);
});

test("extension extraction uses the last extension to defeat double-extension bypass", () => {
  assert.equal(extractExtension("scan.pdf"), "pdf");
  assert.equal(extractExtension("scan.PDF"), "pdf");
  assert.equal(extractExtension("scan.pdf.exe"), "exe");
  assert.equal(extractExtension("noextension"), "");
});

test("validateMedicalFile accepts valid files and rejects spoofing, oversize and empty input", () => {
  const ok = validateMedicalFile({
    data: PDF_BYTES,
    filename: "lab-report.pdf",
    declaredMimeType: "application/pdf",
    maxFileBytes: 1024 * 1024,
  });
  assert.equal(ok.mimeType, "application/pdf");
  assert.equal(ok.extension, "pdf");
  assert.equal(ok.sizeBytes, PDF_BYTES.length);
  assert.equal(ok.sha256.length, 64);

  // MIME spoofing: PNG bytes declared as PDF
  assert.throws(
    () =>
      validateMedicalFile({
        data: PNG_BYTES,
        filename: "fake.pdf",
        declaredMimeType: "application/pdf",
        maxFileBytes: 1024 * 1024,
      }),
    /does not match the declared file type/,
  );

  // Extension mismatch
  assert.throws(
    () =>
      validateMedicalFile({
        data: PDF_BYTES,
        filename: "report.png",
        declaredMimeType: "application/pdf",
        maxFileBytes: 1024 * 1024,
      }),
    /extension does not match/,
  );

  // Unsupported MIME
  assert.throws(
    () =>
      validateMedicalFile({
        data: PDF_BYTES,
        filename: "report.svg",
        declaredMimeType: "image/svg+xml",
        maxFileBytes: 1024 * 1024,
      }),
    /Only PDF, JPEG, PNG and WebP/,
  );

  // Empty
  assert.throws(
    () =>
      validateMedicalFile({
        data: Buffer.alloc(0),
        filename: "empty.pdf",
        declaredMimeType: "application/pdf",
        maxFileBytes: 1024 * 1024,
      }),
    /empty/,
  );

  // Oversize
  assert.throws(
    () =>
      validateMedicalFile({
        data: PDF_BYTES,
        filename: "big.pdf",
        declaredMimeType: "application/pdf",
        maxFileBytes: 10,
      }),
    /maximum allowed size/,
  );

  // Double extension with executable tail
  assert.throws(
    () =>
      validateMedicalFile({
        data: PDF_BYTES,
        filename: "report.pdf.exe",
        declaredMimeType: "application/pdf",
        maxFileBytes: 1024 * 1024,
      }),
    /extension does not match/,
  );
});

test("schemas reject unknown fields and invalid values", () => {
  assert.equal(
    medicalDocumentMetadataSchema.safeParse({ title: "Blood test", category: "laboratory_report" })
      .success,
    true,
  );
  assert.equal(
    medicalDocumentMetadataSchema.safeParse({ title: "Blood test", category: "unknown" }).success,
    false,
  );
  assert.equal(
    medicalDocumentMetadataSchema.safeParse({
      title: "Blood test",
      category: "other",
      storageKey: "abc",
    }).success,
    false,
  );
  assert.equal(medicalDocumentUpdateSchema.safeParse({}).success, false);
  assert.equal(medicalDocumentUpdateSchema.safeParse({ title: "New" }).success, true);
  assert.equal(
    medicalDocumentShareSchema.safeParse({ doctorUserId: new ObjectId().toHexString() }).success,
    true,
  );
  assert.equal(medicalDocumentShareSchema.safeParse({ doctorUserId: "bad" }).success, false);
  assert.equal(medicalDocumentListQuerySchema.safeParse({}).success, true);
  assert.equal(medicalDocumentListQuerySchema.safeParse({ limit: 500 }).success, false);
});

test("serializers never expose storageKey or internal deletion fields", () => {
  const doc: MedicalDocumentDocument = {
    _id: new ObjectId(),
    patientId: new ObjectId(),
    appointmentId: null,
    consultationId: null,
    uploadedBy: new ObjectId(),
    uploadedByRole: "user",
    title: "Blood test",
    originalFilename: "blood.pdf",
    storageKey: generateStorageKey(),
    storageProvider: "local",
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
  const serialized = serializeMedicalDocument(doc);
  assert.equal("storageKey" in serialized, false);
  assert.equal("storageProvider" in serialized, false);
  assert.equal("deletedBy" in serialized, false);
  assert.equal("deletionReason" in serialized, false);
  assert.equal("storageDeletedAt" in serialized, false);
  assert.equal(serialized.id, String(doc._id));

  const share = serializeMedicalDocumentShare({
    _id: new ObjectId(),
    documentId: doc._id,
    patientId: doc.patientId,
    doctorUserId: new ObjectId(),
    appointmentId: null,
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    createdBy: doc.patientId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.equal("revokedBy" in share, false);

  const audit = serializeMedicalDocumentAudit({
    _id: new ObjectId(),
    documentId: doc._id,
    patientId: doc.patientId,
    actorId: doc.patientId,
    actorRole: "user",
    action: "upload",
    outcome: "success",
    correlationId: "cid",
    metadata: {},
    createdAt: new Date(),
  });
  assert.equal("actorId" in audit, false);
  assert.equal("correlationId" in audit, false);
});

test("storage keys are opaque UUIDs and reject traversal attempts", () => {
  const key = generateStorageKey();
  assert.equal(isValidStorageKey(key), true);
  assert.equal(isValidStorageKey("../../etc/passwd"), false);
  assert.equal(isValidStorageKey("sub/dir/file"), false);
  assert.equal(isValidStorageKey(""), false);
});

// ───────────────────────────────────────────────
// Route-level integration tests (in-memory DB + injected auth)
// ───────────────────────────────────────────────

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
        if ("$ne" in operator) {
          return String(doc[key]) !== String(operator.$ne);
        }
        if ("$gt" in operator) {
          return (doc[key] as Date) > (operator.$gt as Date);
        }
        if ("$lt" in operator) {
          return (doc[key] as Date) < (operator.$lt as Date);
        }
        if ("$exists" in operator) {
          const exists = key in doc && doc[key] !== undefined;
          return operator.$exists === true ? exists : !exists;
        }
        if ("$regex" in operator) {
          return new RegExp(String(operator.$regex), String(operator.$options ?? "")).test(
            String(doc[key] ?? ""),
          );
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
      // `$inc` — quota rollback-এ ব্যবহৃত হয়।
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
      // `$expr` quota guard: `$lte: [$add: [$ifNull: ["$usedBytes", 0], size], limit]`
      const expr = filter.$expr as Record<string, unknown> | undefined;
      const baseFilter = Object.fromEntries(
        Object.entries(filter).filter(([key]) => key !== "$expr"),
      );
      const index = docs(name).findIndex((doc) => matches(doc, baseFilter));
      const current = index === -1 ? undefined : docs(name)[index];

      if (expr) {
        const lte = expr.$lte as unknown[] | undefined;
        if (Array.isArray(lte)) {
          const [left, right] = lte as [Record<string, unknown>, number];
          const add = left.$add as unknown[] | undefined;
          if (Array.isArray(add)) {
            const [ifNull, increment] = add as [Record<string, unknown>, number];
            const used = Number(current?.usedBytes ?? ifNull.$ifNull?.[1] ?? 0);
            if (used + Number(increment) > Number(right)) return null;
          }
        }
      }

      if (index === -1) {
        if (Array.isArray(update)) {
          const created: Record<string, unknown> = { _id: new ObjectId(), ...baseFilter };
          const stage = (update[0] as { $set?: Record<string, unknown> })?.$set ?? {};
          for (const [key, value] of Object.entries(stage)) {
            if (value && typeof value === "object" && "$add" in (value as object)) {
              const add = (value as { $add: unknown[] }).$add;
              const [ifNull, increment] = add as [Record<string, unknown>, number];
              created[key] = Number(ifNull.$ifNull?.[1] ?? 0) + Number(increment);
            } else {
              created[key] = value;
            }
          }
          docs(name).push(created);
          return { ...created };
        }
        return null;
      }

      if (Array.isArray(update)) {
        // Aggregation pipeline update — `$set` stage-এর `$add`/`$ifNull` সমর্থন।
        const stage = (update[0] as { $set?: Record<string, unknown> })?.$set ?? {};
        const next: Record<string, unknown> = { ...docs(name)[index] };
        for (const [key, value] of Object.entries(stage)) {
          if (value && typeof value === "object" && "$add" in (value as object)) {
            const add = (value as { $add: unknown[] }).$add;
            const [ifNull, increment] = add as [Record<string, unknown>, number];
            const used = Number(next.usedBytes ?? ifNull.$ifNull?.[1] ?? 0);
            next[key] = used + Number(increment);
          } else {
            next[key] = value;
          }
        }
        docs(name)[index] = next;
        return { ...next };
      }

      const set = (update.$set as Record<string, unknown>) ?? {};
      docs(name)[index] = { ...docs(name)[index], ...set };
      return { ...docs(name)[index] };
    },
    countDocuments: async (filter: Record<string, unknown> = {}) =>
      docs(name).filter((doc) => matches(doc, filter)).length,
    createIndex: async () => "index",
  });

  const db = { collection } as unknown as Db;
  return { db, docs };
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

function createScanner(status: "clean" | "infected" | "scanner_unavailable"): MalwareScanner {
  return {
    provider: "clamav",
    scan: async () => {
      if (status === "clean") return { status: "clean" };
      if (status === "infected") return { status: "infected", signature: "Eicar-Test-Signature" };
      return { status: "scanner_unavailable", reason: "ClamAV scanner is unreachable." };
    },
  };
}

interface TestServer {
  baseUrl: string;
  memory: MemoryDb;
  storage: MedicalStorage & { objects: Map<string, Buffer> };
}

async function startServer(
  context: { after: (fn: () => Promise<void>) => void },
  options: {
    actor: { id: string; role: "user" | "doctor" | "operator" | "admin" };
    scanner?: "clean" | "infected" | "scanner_unavailable";
  },
): Promise<TestServer> {
  const memory = createMemoryDb();
  const storage = createMemoryStorage();
  setMedicalStorageForTests(storage);
  setMalwareScannerForTests(createScanner(options.scanner ?? "clean"));
  setMedicalDocumentConnectionForTests(async () => ({ db: memory.db }));
  // Test-এ rate limit consumer inject — real Mongo connection ছোঁয়া হয় না।
  setMedicalDocumentRateLimitConsumerForTests(async () => ({
    allowed: true,
    retryAfterSeconds: 1,
  }));
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: options.actor.id,
      email: `${options.actor.role}@demo.test`,
      role: options.actor.role,
      accountStatus: "active",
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
    setMedicalStorageForTests(undefined);
    setMalwareScannerForTests(undefined);
    setMedicalDocumentConnectionForTests(null);
    setMedicalDocumentAuthForTests(null);
    setMedicalDocumentRateLimitConsumerForTests(null);
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { baseUrl: `http://127.0.0.1:${address.port}`, memory, storage };
}

function uploadRequest(baseUrl: string, overrides: Partial<{
  title: string;
  category: string;
  filename: string;
  contentType: string;
  body: Buffer;
  appointmentId: string;
}> = {}) {
  return fetch(`${baseUrl}/api/medical-documents`, {
    method: "POST",
    headers: {
      "Content-Type": overrides.contentType ?? "application/pdf",
      "X-Document-Title": overrides.title ?? "Blood test report",
      "X-Document-Category": overrides.category ?? "laboratory_report",
      "X-Document-Filename": overrides.filename ?? "blood-test.pdf",
      ...(overrides.appointmentId ? { "X-Document-Appointment-Id": overrides.appointmentId } : {}),
    },
    body: new Uint8Array(overrides.body ?? PDF_BYTES),
  });
}

test("upload stores a clean document, hides storageKey and writes audit entries", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, memory, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const response = await uploadRequest(baseUrl);
  assert.equal(response.status, 201);
  const payload = (await response.json()) as { data: Record<string, unknown> };
  assert.equal(payload.data.scanStatus, "clean");
  assert.equal(payload.data.status, "active");
  assert.equal("storageKey" in payload.data, false);
  assert.equal(storage.objects.size, 1);

  const audits = memory.docs(MEDICAL_DOCUMENT_AUDIT_COLLECTION);
  assert.ok(audits.some((entry) => entry.action === "upload" && entry.outcome === "success"));
  assert.ok(audits.some((entry) => entry.action === "scan_result"));
});

test("upload rejects MIME spoofing, unsupported types and dangerous content", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const spoofed = await uploadRequest(baseUrl, {
    filename: "fake.pdf",
    contentType: "application/pdf",
    body: PNG_BYTES,
  });
  assert.equal(spoofed.status, 400);

  const svg = await uploadRequest(baseUrl, {
    filename: "vector.svg",
    contentType: "image/svg+xml",
    body: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
  });
  assert.equal(svg.status, 400);

  const executable = await uploadRequest(baseUrl, {
    filename: "tool.pdf",
    contentType: "application/pdf",
    body: Buffer.from("MZ\x90\x00"),
  });
  assert.equal(executable.status, 400);

  assert.equal(storage.objects.size, 0);
});

test("upload rejects an appointment owned by another patient", async (context) => {
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  const appointmentId = new ObjectId();
  memory.docs("appointments").push({
    _id: appointmentId,
    patientId: otherPatientId,
    doctorUserId: new ObjectId(),
    status: "confirmed",
  });

  const response = await uploadRequest(baseUrl, { appointmentId: appointmentId.toHexString() });
  assert.equal(response.status, 403);
});

test("infected uploads stay quarantined and are never served", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
    scanner: "infected",
  });

  const upload = await uploadRequest(baseUrl);
  assert.equal(upload.status, 201);
  const payload = (await upload.json()) as { data: { id: string; scanStatus: string; status: string } };
  assert.equal(payload.data.scanStatus, "infected");
  assert.equal(payload.data.status, "quarantined");

  const preview = await fetch(`${baseUrl}/api/medical-documents/${payload.data.id}/preview`);
  assert.equal(preview.status, 409);
});

test("patient can list, preview, download and delete their own document", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  const list = await fetch(`${baseUrl}/api/medical-documents`);
  assert.equal(list.status, 200);
  const listPayload = (await list.json()) as { data: unknown[]; total: number };
  assert.equal(listPayload.total, 1);

  const preview = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "application/pdf");
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.equal(preview.headers.get("cache-control"), "private, no-store");
  assert.match(preview.headers.get("content-disposition") ?? "", /^inline; filename="blood-test\.pdf"$/);

  const download = await fetch(`${baseUrl}/api/medical-documents/${data.id}/download`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);

  const removal = await fetch(`${baseUrl}/api/medical-documents/${data.id}`, { method: "DELETE" });
  assert.equal(removal.status, 200);
  assert.equal(storage.objects.size, 0);

  const afterDelete = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(afterDelete.status, 404);
});

test("another patient cannot read or delete a document", async (context) => {
  const ownerId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: ownerId.toHexString(), role: "user" },
  });
  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  // অন্য patient-এর identity দিয়ে একই router ব্যবহার করি।
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: new ObjectId().toHexString(),
      email: "other@demo.test",
      role: "user",
      accountStatus: "active",
    };
    next();
  });

  const preview = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(preview.status, 403);
  const removal = await fetch(`${baseUrl}/api/medical-documents/${data.id}`, { method: "DELETE" });
  assert.equal(removal.status, 404);
  assert.equal(memory.docs(MEDICAL_DOCUMENT_COLLECTION).length, 1);
});

test("doctor access requires an active share, eligible doctor and appointment relationship", async (context) => {
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  // Doctor profile + active account + appointment
  memory.docs("doctor_profiles").push({
    _id: new ObjectId(),
    userId: doctorId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  memory.docs("user").push({ _id: doctorId, role: "doctor", accountStatus: "active" });
  const appointmentId = new ObjectId();
  memory.docs("appointments").push({
    _id: appointmentId,
    patientId,
    doctorUserId: doctorId,
    status: "confirmed",
  });

  // Share না থাকলে doctor access পাবে না।
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });
  const denied = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(denied.status, 403);

  // Patient share তৈরি করলে access পাবে।
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: patientId.toHexString(),
      email: "patient@demo.test",
      role: "user",
      accountStatus: "active",
    };
    next();
  });
  const shareResponse = await fetch(`${baseUrl}/api/medical-documents/${data.id}/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      doctorUserId: doctorId.toHexString(),
      appointmentId: appointmentId.toHexString(),
    }),
  });
  assert.equal(shareResponse.status, 201);
  const sharePayload = (await shareResponse.json()) as { data: { id: string } };

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });
  const allowed = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(allowed.status, 200);

  // Revoke করলে সঙ্গে সঙ্গে access বন্ধ।
  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: patientId.toHexString(),
      email: "patient@demo.test",
      role: "user",
      accountStatus: "active",
    };
    next();
  });
  const revoke = await fetch(
    `${baseUrl}/api/medical-documents/${data.id}/shares/${sharePayload.data.id}`,
    { method: "DELETE" },
  );
  assert.equal(revoke.status, 200);

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });
  const afterRevoke = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(afterRevoke.status, 403);
});

test("operators and admins are denied clinical document access", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  for (const role of ["operator", "admin"] as const) {
    setMedicalDocumentAuthForTests((request, _response, next) => {
      request.authUser = {
        id: new ObjectId().toHexString(),
        email: `${role}@demo.test`,
        role,
        accountStatus: "active",
      };
      next();
    });
    const preview = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
    assert.equal(preview.status, 403, `${role} must be denied`);
  }
});

test("expired shares deny doctor access", async (context) => {
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  memory.docs("doctor_profiles").push({
    _id: new ObjectId(),
    userId: doctorId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  memory.docs("user").push({ _id: doctorId, role: "doctor", accountStatus: "active" });
  const appointmentId = new ObjectId();
  memory.docs("appointments").push({
    _id: appointmentId,
    patientId,
    doctorUserId: doctorId,
    status: "confirmed",
  });
  memory.docs(MEDICAL_DOCUMENT_SHARE_COLLECTION).push({
    _id: new ObjectId(),
    documentId: new ObjectId(data.id),
    patientId,
    doctorUserId: doctorId,
    appointmentId,
    expiresAt: new Date(Date.now() - 60_000),
    revokedAt: null,
    revokedBy: null,
    createdBy: patientId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });
  const preview = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(preview.status, 403);
});

test("patient can read their own access history", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  const audit = await fetch(`${baseUrl}/api/medical-documents/${data.id}/audit`);
  assert.equal(audit.status, 200);
  const payload = (await audit.json()) as { data: { action: string }[] };
  assert.ok(payload.data.some((entry) => entry.action === "upload"));
});

test("storage failure during upload rolls back quota and leaves no orphan object", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, memory, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  storage.put = async () => {
    throw new Error("storage down");
  };

  const response = await uploadRequest(baseUrl);
  assert.equal(response.status, 500);
  assert.equal(memory.docs(MEDICAL_DOCUMENT_COLLECTION).length, 0);
  const quota = memory.docs("medical_document_quotas")[0];
  assert.equal(Number(quota?.usedBytes ?? 0), 0);
});

test("cleanupPendingMedicalDocumentDeletions is idempotent and skips invalid keys", async () => {
  const memory = createMemoryDb();
  const storage = createMemoryStorage();
  const patientId = new ObjectId();
  const validKey = generateStorageKey();
  storage.objects.set(validKey, PDF_BYTES);

  memory.docs(MEDICAL_DOCUMENT_COLLECTION).push(
    {
      _id: new ObjectId(),
      patientId,
      storageKey: validKey,
      sizeBytes: 100,
      status: "pending_deletion",
      storageDeletedAt: null,
    },
    {
      _id: new ObjectId(),
      patientId,
      storageKey: "../../etc/passwd",
      sizeBytes: 100,
      status: "pending_deletion",
      storageDeletedAt: null,
    },
  );

  const first = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(first.processed, 2);
  assert.equal(first.deleted, 1);
  assert.equal(first.failed, 1);
  assert.equal(storage.objects.size, 0);

  const second = await cleanupPendingMedicalDocumentDeletions(memory.db, storage);
  assert.equal(second.processed, 1);
  assert.equal(second.deleted, 0);
  assert.equal(second.failed, 1);
});

test("quota is enforced atomically — a second upload over the limit is rejected", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, memory, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  // Quota limit ছোট করে দিই যাতে দ্বিতীয় upload আটকে যায়।
  const previous = process.env.MEDICAL_MAX_PATIENT_BYTES;
  process.env.MEDICAL_MAX_PATIENT_BYTES = String(PDF_BYTES.length + 10);
  context.after(() => {
    if (previous === undefined) delete process.env.MEDICAL_MAX_PATIENT_BYTES;
    else process.env.MEDICAL_MAX_PATIENT_BYTES = previous;
  });

  const first = await uploadRequest(baseUrl);
  assert.equal(first.status, 201);

  const second = await uploadRequest(baseUrl);
  assert.equal(second.status, 413);

  // ব্যর্থ upload কোনো object বা document রেখে যায় না।
  assert.equal(storage.objects.size, 1);
  assert.equal(memory.docs(MEDICAL_DOCUMENT_COLLECTION).length, 1);
  const quota = memory.docs("medical_document_quotas")[0];
  assert.equal(Number(quota?.usedBytes), PDF_BYTES.length);
});

test("operator is denied shared-document listing and cannot be a share recipient", async (context) => {
  const patientId = new ObjectId();
  const operatorId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  // Operator-এর জন্য doctor profile থাকলেও সে eligible recipient নয়।
  memory.docs("doctor_profiles").push({
    _id: new ObjectId(),
    userId: operatorId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  memory.docs("user").push({ _id: operatorId, role: "operator", accountStatus: "active" });
  const appointmentId = new ObjectId();
  memory.docs("appointments").push({
    _id: appointmentId,
    patientId,
    doctorUserId: operatorId,
    status: "confirmed",
  });

  const share = await fetch(`${baseUrl}/api/medical-documents/${data.id}/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ doctorUserId: operatorId.toHexString() }),
  });
  assert.equal(share.status, 400);

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: operatorId.toHexString(),
      email: "operator@demo.test",
      role: "operator",
      accountStatus: "active",
    };
    next();
  });
  const listing = await fetch(
    `${baseUrl}/api/medical-documents/doctor/patients/${patientId.toHexString()}?appointmentId=${appointmentId.toHexString()}`,
  );
  assert.equal(listing.status, 403);
});

test("doctor shared listing only returns documents shared for the active appointment", async (context) => {
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  memory.docs("doctor_profiles").push({
    _id: new ObjectId(),
    userId: doctorId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  memory.docs("user").push({ _id: doctorId, role: "doctor", accountStatus: "active" });

  const activeAppointmentId = new ObjectId();
  const otherAppointmentId = new ObjectId();
  memory.docs("appointments").push(
    { _id: activeAppointmentId, patientId, doctorUserId: doctorId, status: "confirmed" },
    { _id: otherAppointmentId, patientId, doctorUserId: doctorId, status: "completed" },
  );

  // Share শুধু অন্য (completed) appointment-এর জন্য।
  memory.docs(MEDICAL_DOCUMENT_SHARE_COLLECTION).push({
    _id: new ObjectId(),
    documentId: new ObjectId(data.id),
    patientId,
    doctorUserId: doctorId,
    appointmentId: otherAppointmentId,
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    createdBy: patientId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });
  const listing = await fetch(
    `${baseUrl}/api/medical-documents/doctor/patients/${patientId.toHexString()}?appointmentId=${activeAppointmentId.toHexString()}`,
  );
  assert.equal(listing.status, 200);
  const payload = (await listing.json()) as { data: unknown[] };
  assert.equal(payload.data.length, 0);
});

test("blank optional env values do not break medical storage configuration parsing", async () => {
  const { getMedicalStorageConfig } = await import("../src/config/env.js");
  const keys = [
    "MEDICAL_STORAGE_PROVIDER",
    "MEDICAL_STORAGE_LOCAL_DIR",
    "MEDICAL_STORAGE_S3_BUCKET",
    "MEDICAL_STORAGE_S3_REGION",
    "MEDICAL_STORAGE_S3_ENDPOINT",
    "MEDICAL_STORAGE_S3_ACCESS_KEY_ID",
    "MEDICAL_STORAGE_S3_SECRET_ACCESS_KEY",
    "MEDICAL_STORAGE_S3_FORCE_PATH_STYLE",
    "MEDICAL_STORAGE_S3_SSE",
    "MEDICAL_STORAGE_S3_KMS_KEY_ID",
    "MEDICAL_MAX_FILE_BYTES",
    "MEDICAL_MAX_PATIENT_BYTES",
    "MEDICAL_SCANNER_PROVIDER",
    "MEDICAL_CLAMAV_HOST",
    "MEDICAL_CLAMAV_PORT",
    "MEDICAL_CLAMAV_TIMEOUT_MS",
    "MEDICAL_SCANNER_DEV_BYPASS",
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = "";

  try {
    const config = getMedicalStorageConfig();
    assert.equal(config.MEDICAL_STORAGE_PROVIDER, "local");
    assert.equal(config.MEDICAL_SCANNER_PROVIDER, "clamav");
    assert.equal(config.MEDICAL_STORAGE_LOCAL_DIR, undefined);
    assert.equal(config.MEDICAL_STORAGE_S3_ENDPOINT, undefined);
    assert.equal(config.MEDICAL_MAX_FILE_BYTES, undefined);
    assert.equal(config.MEDICAL_SCANNER_DEV_BYPASS, undefined);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("local filesystem storage writes private files, blocks traversal and deletes idempotently", async (context) => {
  const { mkdtemp, rm, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { getMedicalStorage, setMedicalStorageForTests } = await import("../src/lib/medical-storage.js");

  const baseDir = await mkdtemp(path.join(tmpdir(), "procare-medical-"));
  context.after(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  const previousDir = process.env.MEDICAL_STORAGE_LOCAL_DIR;
  const previousProvider = process.env.MEDICAL_STORAGE_PROVIDER;
  process.env.MEDICAL_STORAGE_PROVIDER = "local";
  process.env.MEDICAL_STORAGE_LOCAL_DIR = baseDir;
  setMedicalStorageForTests(undefined);
  context.after(() => {
    if (previousDir === undefined) delete process.env.MEDICAL_STORAGE_LOCAL_DIR;
    else process.env.MEDICAL_STORAGE_LOCAL_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.MEDICAL_STORAGE_PROVIDER;
    else process.env.MEDICAL_STORAGE_PROVIDER = previousProvider;
    setMedicalStorageForTests(undefined);
  });

  const storage = getMedicalStorage();
  assert.equal(storage.provider, "local");

  const key = generateStorageKey();
  await storage.put(key, PDF_BYTES, "application/pdf");
  assert.equal(await storage.exists(key), true);
  assert.deepEqual(await storage.getBuffer(key), PDF_BYTES);

  // ফাইলটি base directory-র ভেতরেই আছে এবং mode 0600।
  const fileStat = await stat(path.join(baseDir, key));
  assert.equal(fileStat.isFile(), true);
  if (process.platform !== "win32") {
    assert.equal(fileStat.mode & 0o777, 0o600);
  }

  // Path traversal ও অবৈধ key প্রত্যাখ্যাত।
  await assert.rejects(() => storage.getBuffer("../../etc/passwd"));
  await assert.rejects(() => storage.put("sub/dir/file", PDF_BYTES, "application/pdf"));

  // Delete idempotent — দ্বিতীয়বার delete ব্যর্থ হয় না।
  await storage.delete(key);
  await storage.delete(key);
  assert.equal(await storage.exists(key), false);

  const health = await storage.healthCheck();
  assert.equal(health.ok, true);
});

test("production fails closed when the malware scanner is unavailable", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl, memory, storage } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
    scanner: "scanner_unavailable",
  });

  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  context.after(() => {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });

  const response = await uploadRequest(baseUrl);
  assert.equal(response.status, 503);
  assert.equal(memory.docs(MEDICAL_DOCUMENT_COLLECTION).length, 0);
  assert.equal(storage.objects.size, 0);
  const quota = memory.docs("medical_document_quotas")[0];
  assert.equal(Number(quota?.usedBytes ?? 0), 0);
});

test("upload rate limit blocks excessive uploads with 429", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  // প্রথম upload অনুমোদিত, দ্বিতীয়টি rate limited।
  let calls = 0;
  setMedicalDocumentRateLimitConsumerForTests(async () => {
    calls += 1;
    return calls === 1
      ? { allowed: true, retryAfterSeconds: 1 }
      : { allowed: false, retryAfterSeconds: 60 };
  });

  const first = await uploadRequest(baseUrl);
  assert.equal(first.status, 201);

  const second = await uploadRequest(baseUrl);
  assert.equal(second.status, 429);
  assert.equal(second.headers.get("retry-after"), "60");
});

test("direct preview and download enforce appointment-scoped consent", async (context) => {
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const { baseUrl, memory } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });

  const upload = await uploadRequest(baseUrl);
  const { data } = (await upload.json()) as { data: { id: string } };

  memory.docs("doctor_profiles").push({
    _id: new ObjectId(),
    userId: doctorId,
    verificationStatus: "approved",
    verifiedBadge: true,
  });
  memory.docs("user").push({ _id: doctorId, role: "doctor", accountStatus: "active" });

  // Share একটি completed appointment-এর জন্য — direct preview/download নয়।
  const completedAppointmentId = new ObjectId();
  memory.docs("appointments").push({
    _id: completedAppointmentId,
    patientId,
    doctorUserId: doctorId,
    status: "completed",
  });
  memory.docs(MEDICAL_DOCUMENT_SHARE_COLLECTION).push({
    _id: new ObjectId(),
    documentId: new ObjectId(data.id),
    patientId,
    doctorUserId: doctorId,
    appointmentId: completedAppointmentId,
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    createdBy: patientId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  setMedicalDocumentAuthForTests((request, _response, next) => {
    request.authUser = {
      id: doctorId.toHexString(),
      email: "doctor@demo.test",
      role: "doctor",
      accountStatus: "active",
    };
    next();
  });

  const preview = await fetch(`${baseUrl}/api/medical-documents/${data.id}/preview`);
  assert.equal(preview.status, 403);
  const download = await fetch(`${baseUrl}/api/medical-documents/${data.id}/download`);
  assert.equal(download.status, 403);
});

test("storage config errors surface as 503 rather than leaking details", async (context) => {
  const patientId = new ObjectId();
  const { baseUrl } = await startServer(context, {
    actor: { id: patientId.toHexString(), role: "user" },
  });
  setMedicalStorageForTests({
    provider: "local",
    put: async () => {
      throw new MedicalStorageConfigError("MEDICAL_STORAGE_LOCAL_DIR is not configured.");
    },
    getStream: async () => {
      throw new Error("unused");
    },
    getBuffer: async () => {
      throw new Error("unused");
    },
    delete: async () => undefined,
    exists: async () => false,
    healthCheck: async () => ({ ok: false, reason: "not configured" }),
  });

  const response = await uploadRequest(baseUrl);
  assert.equal(response.status, 503);
});

// ───────────────────────────────────────────────
// Isolated database integration (optional)
// ───────────────────────────────────────────────

const hasDatabase = isTestDatabaseAvailable();

test(
  "isolated database: indexes and document persistence work end to end",
  { skip: hasDatabase ? false : "MongoDB test database is not configured" },
  async (context) => {
    const handle = await openIsolatedTestDatabase();
    context.after(async () => {
      await handle.cleanup();
    });

    const { ensureMedicalDocumentIndexes, resetMedicalDocumentIndexesForTests } = await import(
      "../src/lib/medical-documents.js"
    );
    resetMedicalDocumentIndexesForTests();
    await ensureMedicalDocumentIndexes(handle.db);

    const patientId = new ObjectId();
    const doc: MedicalDocumentDocument = {
      _id: new ObjectId(),
      patientId,
      appointmentId: null,
      consultationId: null,
      uploadedBy: patientId,
      uploadedByRole: "user",
      title: "Integration report",
      originalFilename: "integration.pdf",
      storageKey: generateStorageKey(),
      storageProvider: "local",
      mimeType: "application/pdf",
      sizeBytes: PDF_BYTES.length,
      sha256: "b".repeat(64),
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
    await handle.db.collection(MEDICAL_DOCUMENT_COLLECTION).insertOne(doc);

    const found = await handle.db
      .collection<MedicalDocumentDocument>(MEDICAL_DOCUMENT_COLLECTION)
      .findOne({ _id: doc._id });
    assert.equal(found?.title, "Integration report");

    // Unique storageKey index
    await assert.rejects(
      handle.db.collection(MEDICAL_DOCUMENT_COLLECTION).insertOne({ ...doc, _id: new ObjectId() }),
    );
  },
);
