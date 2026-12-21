import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId, type Db } from "mongodb";

import {
  createSupportTicket,
  serializeAdminSupportTicket,
  supportTicketIdempotencyKeySchema,
  supportTicketSubmissionSchema,
  SupportTicketIdempotencyConflictError,
  type SupportTicketDocument,
} from "../src/lib/support-tickets.js";

const validSubmission = {
  name: "Samira Example",
  email: "samira@example.com",
  subject: "Appointment support",
  message: "Please help me update my appointment details.",
};

function createInMemoryDb() {
  const documents = new Map<string, SupportTicketDocument>();
  const collection = {
    createIndex: async () => "index",
    findOne: async (filter: { idempotencyKey: string }) =>
      documents.get(filter.idempotencyKey) ?? null,
    insertOne: async (document: Omit<SupportTicketDocument, "_id">) => {
      const key = document.idempotencyKey;
      if (documents.has(key)) {
        throw Object.assign(new Error("Duplicate key"), { code: 11000 });
      }
      documents.set(key, { ...document, _id: new ObjectId() });
      return { acknowledged: true };
    },
  };
  const db = { collection: () => collection } as unknown as Db;
  return { db, documents };
}

test("support ticket submission validates strict contact fields and UUID idempotency keys", () => {
  assert.equal(supportTicketSubmissionSchema.safeParse(validSubmission).success, true);
  assert.equal(
    supportTicketSubmissionSchema.safeParse({ ...validSubmission, role: "admin" }).success,
    false,
  );
  assert.equal(supportTicketSubmissionSchema.safeParse({ ...validSubmission, message: "short" }).success, false);
  assert.equal(supportTicketIdempotencyKeySchema.safeParse("not-a-uuid").success, false);
});

test("concurrent identical ticket submissions create one ticket and replay its reference", async () => {
  const { db, documents } = createInMemoryDb();
  const key = "a875b7d3-cb65-4384-b835-34a8d1b4d21f";

  const results = await Promise.all([
    createSupportTicket(db, key, validSubmission),
    createSupportTicket(db, key, validSubmission),
  ]);

  assert.equal(documents.size, 1);
  assert.equal(results[0].ticketReference, results[1].ticketReference);
  assert.equal(results.filter((result) => result.replayed).length, 1);
});

test("a reused key with different ticket content conflicts without exposing idempotency data", async () => {
  const { db, documents } = createInMemoryDb();
  const key = "bea0e21c-57dd-4480-a60e-0b2f3f2113ab";
  await createSupportTicket(db, key, validSubmission);

  await assert.rejects(
    createSupportTicket(db, key, { ...validSubmission, subject: "Different subject" }),
    SupportTicketIdempotencyConflictError,
  );

  const stored = [...documents.values()][0];
  assert.ok(stored);
  const adminTicket = serializeAdminSupportTicket(stored);
  assert.equal("idempotencyKey" in adminTicket, false);
  assert.equal("medicalProfile" in adminTicket, false);
});
