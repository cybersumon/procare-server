/**
 * Phase 16A — Admin detail endpoints, operator provisioning ও patient support workflow।
 * In-memory DB + injected auth stub দিয়ে route-level behaviour যাচাই করা হয়।
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { ObjectId, type Db, type Document } from "mongodb";

import { createAdminDetailRouter } from "../src/routes/admin.routes.js";
import { createContactRouter } from "../src/routes/contact.routes.js";
import { requireRole } from "../src/middleware/role.middleware.js";
import {
  createOperatorSchema,
  OperatorEmailConflictError,
  provisionOperatorAccount,
  type OperatorProvisioningAdapter,
} from "../src/lib/operator-accounts.js";
import {
  appendSupportTicketReply,
  patientSupportTicketSchema,
  serializeAdminSupportTicket,
  serializePatientSupportTicket,
  supportTicketReplySchema,
  SUPPORT_TICKET_COLLECTION,
  type SupportTicketDocument,
} from "../src/lib/support-tickets.js";
import { APPOINTMENT_COLLECTION } from "../src/lib/appointments.js";
import { PAYMENT_COLLECTION } from "../src/lib/payments.js";

// ─────────────────────────────────────────────────────────────
// In-memory DB helper
// ─────────────────────────────────────────────────────────────

function matches(doc: Document, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const ops = value as Record<string, unknown>;
      if ("$ne" in ops) return String(doc[key]) !== String(ops.$ne);
      if ("$in" in ops) {
        const list = ops.$in as unknown[];
        return list.some((item) => String(doc[key]) === String(item));
      }
    }
    if (value && typeof value === "object" && "_bsontype" in value) {
      return String(doc[key]) === String(value);
    }
    return doc[key] === value;
  });
}

function createMemoryDb() {
  const collections = new Map<string, Document[]>();
  const docs = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };

  const db = {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>) => {
        const found = docs(name).find((doc) => matches(doc, filter));
        return found ? { ...found } : null;
      },
      find: (filter: Record<string, unknown> = {}) => {
        const matched = () => docs(name).filter((doc) => matches(doc, filter));
        const chain = {
          sort: () => chain,
          skip: () => chain,
          limit: () => chain,
          toArray: async () => matched().map((doc) => ({ ...doc })),
        };
        return chain;
      },
      findOneAndUpdate: async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
      ) => {
        const index = docs(name).findIndex((doc) => matches(doc, filter));
        if (index === -1) return null;
        const current = { ...docs(name)[index] };
        if (update.$set) Object.assign(current, update.$set);
        if (update.$push) {
          for (const [key, value] of Object.entries(update.$push)) {
            const existing = Array.isArray(current[key]) ? [...(current[key] as unknown[])] : [];
            existing.push(value);
            current[key] = existing;
          }
        }
        docs(name)[index] = current;
        return { ...current };
      },
      insertOne: async (doc: Document) => {
        docs(name).push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
      },
      countDocuments: async (filter: Record<string, unknown> = {}) =>
        docs(name).filter((doc) => matches(doc, filter)).length,
      createIndex: async () => "index",
    }),
  } as unknown as Db;

  return { db, docs };
}

function testAuth(role: "admin" | "user" | "operator", userId: ObjectId) {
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

async function startServer(
  context: { after: (fn: () => Promise<void>) => void },
  mount: (app: express.Express) => void,
) {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function createStubAdapter(overrides: Partial<OperatorProvisioningAdapter> = {}) {
  const created: Array<Record<string, unknown>> = [];
  const linked: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const adapter: OperatorProvisioningAdapter = {
    hashPassword: async (password) => `hashed:${password}`,
    createUser: async (user) => {
      created.push(user);
      return { id: user.id };
    },
    linkCredentialAccount: async (account) => {
      linked.push(account);
      return account;
    },
    deleteUser: async (userId) => {
      deleted.push(userId);
    },
    ...overrides,
  };
  return { adapter, created, linked, deleted };
}

// ─────────────────────────────────────────────────────────────
// 1. Admin detail endpoints
// ─────────────────────────────────────────────────────────────

test("admin detail endpoints enforce admin role and validate identifiers", async (context) => {
  const { db } = createMemoryDb();
  const adminId = new ObjectId();
  const userId = new ObjectId();
  const connection = async () => ({ db, client: {} });

  const baseUrl = await startServer(context, (app) => {
    app.use(
      "/api/admin",
      testAuth("admin", adminId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => createStubAdapter().adapter,
      }),
    );
    app.use(
      "/api/patient",
      testAuth("user", userId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => createStubAdapter().adapter,
      }),
    );
  });

  // Non-admin → 403
  for (const path of [
    `/api/patient/appointments/${new ObjectId()}`,
    `/api/patient/transactions/${new ObjectId()}`,
    `/api/patient/tickets/${new ObjectId()}`,
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 403, path);
  }

  // Invalid ID → 400
  for (const path of [
    "/api/admin/appointments/not-an-id",
    "/api/admin/transactions/not-an-id",
    "/api/admin/tickets/not-an-id",
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 400, path);
  }

  // Missing record → 404
  for (const path of [
    `/api/admin/appointments/${new ObjectId()}`,
    `/api/admin/transactions/${new ObjectId()}`,
    `/api/admin/tickets/${new ObjectId()}`,
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 404, path);
  }
});

test("admin detail endpoints return serialized records by ID", async (context) => {
  const { db, docs } = createMemoryDb();
  const adminId = new ObjectId();
  const appointmentId = new ObjectId();
  const transactionId = new ObjectId();
  const ticketId = new ObjectId();

  docs(APPOINTMENT_COLLECTION).push({
    _id: appointmentId,
    bookingReference: "PRC-ABC12345",
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    doctorUserId: new ObjectId(),
    slotId: new ObjectId(),
    localDate: "2026-12-25",
    start: "10:00",
    end: "10:30",
    startAt: new Date("2026-12-25T04:00:00.000Z"),
    endAt: new Date("2026-12-25T04:30:00.000Z"),
    doctorName: "Dr. Demo",
    clinic: "Demo Clinic",
    fee: 600,
    mode: "online",
    status: "confirmed",
    symptoms: ["private symptom"],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  docs(PAYMENT_COLLECTION).push({
    _id: transactionId,
    appointmentId,
    bookingReference: "PRC-ABC12345",
    tranId: "PRC-TXN-DEMO",
    amount: 600,
    currency: "BDT",
    paymentStatus: "paid",
    gatewayStatus: "VALID",
    storePasswd: "never-expose",
    valId: "private-val-id",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  docs(SUPPORT_TICKET_COLLECTION).push({
    _id: ticketId,
    ticketReference: "PRC-SUP-DEMO",
    idempotencyKey: "key",
    name: "Samira Example",
    email: "samira@example.com",
    subject: "Help",
    message: "Please help with my booking.",
    status: "open",
    patientId: null,
    replies: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const connection = async () => ({ db, client: {} });
  const baseUrl = await startServer(context, (app) => {
    app.use(
      "/api/admin",
      testAuth("admin", adminId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => createStubAdapter().adapter,
      }),
    );
  });

  const appointmentResponse = await fetch(`${baseUrl}/api/admin/appointments/${appointmentId}`);
  assert.equal(appointmentResponse.status, 200);
  const appointmentBody = (await appointmentResponse.json()) as { data: Record<string, unknown> };
  assert.equal(appointmentBody.data.id, appointmentId.toHexString());
  assert.equal("symptoms" in appointmentBody.data, false);

  const transactionResponse = await fetch(`${baseUrl}/api/admin/transactions/${transactionId}`);
  assert.equal(transactionResponse.status, 200);
  const transactionBody = (await transactionResponse.json()) as { data: Record<string, unknown> };
  assert.equal(transactionBody.data.paymentStatus, "paid");
  assert.equal("storePasswd" in transactionBody.data, false);
  assert.equal("valId" in transactionBody.data, false);

  const ticketResponse = await fetch(`${baseUrl}/api/admin/tickets/${ticketId}`);
  assert.equal(ticketResponse.status, 200);
  const ticketBody = (await ticketResponse.json()) as { data: Record<string, unknown> };
  assert.equal(ticketBody.data.ticketReference, "PRC-SUP-DEMO");
  assert.deepEqual(ticketBody.data.replies, []);
});

// ─────────────────────────────────────────────────────────────
// 2. Operator account creation
// ─────────────────────────────────────────────────────────────

test("operator creation validates input and rejects privilege fields", () => {
  const valid = { name: "Operator One", email: "Operator@Example.com", password: "Password1" };
  const parsed = createOperatorSchema.parse(valid);
  assert.equal(parsed.email, "operator@example.com");

  assert.equal(createOperatorSchema.safeParse({ ...valid, role: "admin" }).success, false);
  assert.equal(createOperatorSchema.safeParse({ ...valid, name: "A" }).success, false);
  assert.equal(createOperatorSchema.safeParse({ ...valid, email: "invalid" }).success, false);
  assert.equal(createOperatorSchema.safeParse({ ...valid, password: "short" }).success, false);
  assert.equal(createOperatorSchema.safeParse({ ...valid, password: "alllowercase1" }).success, false);
});

test("operator provisioning hashes password, forces operator role, and rolls back on failure", async () => {
  const { adapter, created, linked, deleted } = createStubAdapter();
  const result = await provisionOperatorAccount(adapter, {
    name: "Operator One",
    email: "operator@example.com",
    password: "Password1",
  });

  assert.equal(result.role, "operator");
  assert.equal(created.length, 1);
  assert.equal(created[0]?.role, "operator");
  assert.equal(created[0]?.accountStatus, "active");
  assert.equal(linked.length, 1);
  assert.equal(linked[0]?.password, "hashed:Password1");
  assert.equal("password" in result, false);

  // Credential linking ব্যর্থ হলে user rollback হয়।
  const failing = createStubAdapter({
    linkCredentialAccount: async () => {
      throw new Error("link failed");
    },
  });
  await assert.rejects(
    provisionOperatorAccount(failing.adapter, {
      name: "Operator Two",
      email: "two@example.com",
      password: "Password1",
    }),
    /link failed/,
  );
  assert.equal(failing.deleted.length, 1);

  // Duplicate email → conflict error।
  const duplicate = createStubAdapter({
    createUser: async () => {
      throw Object.assign(new Error("duplicate"), { code: 11000 });
    },
  });
  await assert.rejects(
    provisionOperatorAccount(duplicate.adapter, {
      name: "Operator Three",
      email: "three@example.com",
      password: "Password1",
    }),
    OperatorEmailConflictError,
  );
});

test("admin operator creation route enforces role, duplicate protection, and hides passwords", async (context) => {
  const { db, docs } = createMemoryDb();
  const adminId = new ObjectId();
  const userId = new ObjectId();
  const connection = async () => ({ db, client: {} });
  const stub = createStubAdapter();

  const baseUrl = await startServer(context, (app) => {
    app.use(
      "/api/admin",
      testAuth("admin", adminId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => stub.adapter,
      }),
    );
    app.use(
      "/api/patient",
      testAuth("user", userId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => stub.adapter,
      }),
    );
  });

  const body = JSON.stringify({
    name: "Operator One",
    email: "operator@example.com",
    password: "Password1",
  });

  // Non-admin → 403
  const forbidden = await fetch(`${baseUrl}/api/patient/operators`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  assert.equal(forbidden.status, 403);

  // Invalid input → 400
  const invalid = await fetch(`${baseUrl}/api/admin/operators`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "X", email: "bad", password: "short" }),
  });
  assert.equal(invalid.status, 400);

  // Valid → 201, no password in response
  const created = await fetch(`${baseUrl}/api/admin/operators`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as { data: Record<string, unknown> };
  assert.equal(createdBody.data.role, "operator");
  assert.equal("password" in createdBody.data, false);
  assert.equal("passwordHash" in createdBody.data, false);

  // Duplicate email → 409
  docs("user").push({ _id: new ObjectId(), email: "operator@example.com" });
  const duplicate = await fetch(`${baseUrl}/api/admin/operators`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  assert.equal(duplicate.status, 409);
});

// ─────────────────────────────────────────────────────────────
// 3. Patient support ticket workflow
// ─────────────────────────────────────────────────────────────

test("support ticket schemas validate message length and reject extra fields", () => {
  assert.equal(
    patientSupportTicketSchema.safeParse({ subject: "Help", message: "Please help me." }).success,
    true,
  );
  assert.equal(
    patientSupportTicketSchema.safeParse({ subject: "Help", message: "short" }).success,
    false,
  );
  assert.equal(
    patientSupportTicketSchema.safeParse({ subject: "Help", message: "Please help me.", role: "admin" })
      .success,
    false,
  );
  assert.equal(supportTicketReplySchema.safeParse({ message: "   " }).success, false);
  assert.equal(supportTicketReplySchema.safeParse({ message: "x".repeat(2001) }).success, false);
  assert.equal(supportTicketReplySchema.safeParse({ message: "Thanks" }).success, true);
});

test("patient support routes enforce ownership and persist replies", async (context) => {
  const { db, docs } = createMemoryDb();
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const ownTicketId = new ObjectId();
  const otherTicketId = new ObjectId();
  const closedTicketId = new ObjectId();
  const connection = async () => ({ db, client: {} });

  docs("user").push({ _id: patientId, name: "Samira Example", email: "samira@example.com" });
  docs(SUPPORT_TICKET_COLLECTION).push(
    {
      _id: ownTicketId,
      ticketReference: "PRC-SUP-OWN",
      idempotencyKey: "own",
      name: "Samira Example",
      email: "samira@example.com",
      subject: "Own ticket",
      message: "This is my own support ticket message.",
      status: "open",
      patientId,
      replies: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      _id: otherTicketId,
      ticketReference: "PRC-SUP-OTHER",
      idempotencyKey: "other",
      name: "Other Patient",
      email: "other@example.com",
      subject: "Other ticket",
      message: "This belongs to another patient entirely.",
      status: "open",
      patientId: otherPatientId,
      replies: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      _id: closedTicketId,
      ticketReference: "PRC-SUP-CLOSED",
      idempotencyKey: "closed",
      name: "Samira Example",
      email: "samira@example.com",
      subject: "Closed ticket",
      message: "This ticket has already been closed.",
      status: "closed",
      patientId,
      replies: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  );

  const baseUrl = await startServer(context, (app) => {
    app.use(
      "/api/contact",
      createContactRouter({
        getMongoConnection: connection as never,
        patientAuth: [testAuth("user", patientId), requireRole("user")],
      }),
    );
  });

  // Listing returns only own tickets
  const listResponse = await fetch(`${baseUrl}/api/contact/my-tickets`);
  assert.equal(listResponse.status, 200);
  const listBody = (await listResponse.json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    listBody.data.map((ticket) => ticket.id).sort(),
    [ownTicketId.toHexString(), closedTicketId.toHexString()].sort(),
  );

  // Own detail → 200
  const ownResponse = await fetch(`${baseUrl}/api/contact/my-tickets/${ownTicketId}`);
  assert.equal(ownResponse.status, 200);

  // Another patient's ticket → 404
  const otherResponse = await fetch(`${baseUrl}/api/contact/my-tickets/${otherTicketId}`);
  assert.equal(otherResponse.status, 404);

  // Invalid ID → 400
  const invalidResponse = await fetch(`${baseUrl}/api/contact/my-tickets/not-an-id`);
  assert.equal(invalidResponse.status, 400);

  // Reply to own ticket persists and reopens
  const replyResponse = await fetch(`${baseUrl}/api/contact/my-tickets/${ownTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Any update on this?" }),
  });
  assert.equal(replyResponse.status, 201);
  const replyBody = (await replyResponse.json()) as {
    data: { replies: Array<{ authorRole: string; message: string }> };
  };
  assert.equal(replyBody.data.replies.length, 1);
  assert.equal(replyBody.data.replies[0]?.authorRole, "patient");
  assert.equal(replyBody.data.replies[0]?.message, "Any update on this?");

  // Empty reply → 400
  const emptyReply = await fetch(`${baseUrl}/api/contact/my-tickets/${ownTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "   " }),
  });
  assert.equal(emptyReply.status, 400);

  // Reply to another patient's ticket → 404
  const foreignReply = await fetch(`${baseUrl}/api/contact/my-tickets/${otherTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Trying to reply to someone else." }),
  });
  assert.equal(foreignReply.status, 404);

  // Reply to closed ticket → 409
  const closedReply = await fetch(`${baseUrl}/api/contact/my-tickets/${closedTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Reopening a closed ticket." }),
  });
  assert.equal(closedReply.status, 409);
});

test("admin ticket replies persist, move open tickets to in_progress, and block closed tickets", async (context) => {
  const { db, docs } = createMemoryDb();
  const adminId = new ObjectId();
  const openTicketId = new ObjectId();
  const closedTicketId = new ObjectId();
  const connection = async () => ({ db, client: {} });

  docs("user").push({ _id: adminId, name: "Admin One", email: "admin@example.com" });
  docs(SUPPORT_TICKET_COLLECTION).push(
    {
      _id: openTicketId,
      ticketReference: "PRC-SUP-OPEN",
      idempotencyKey: "open",
      name: "Samira Example",
      email: "samira@example.com",
      subject: "Open ticket",
      message: "This ticket is still open for replies.",
      status: "open",
      patientId: null,
      replies: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      _id: closedTicketId,
      ticketReference: "PRC-SUP-CLOSED",
      idempotencyKey: "closed",
      name: "Samira Example",
      email: "samira@example.com",
      subject: "Closed ticket",
      message: "This ticket is closed and cannot be replied to.",
      status: "closed",
      patientId: null,
      replies: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  );

  const baseUrl = await startServer(context, (app) => {
    app.use(
      "/api/admin",
      testAuth("admin", adminId),
      requireRole("admin"),
      createAdminDetailRouter({
        getMongoConnection: connection as never,
        getProvisioningAdapter: async () => createStubAdapter().adapter,
      }),
    );
  });

  const replyResponse = await fetch(`${baseUrl}/api/admin/tickets/${openTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "We are looking into this." }),
  });
  assert.equal(replyResponse.status, 201);
  const replyBody = (await replyResponse.json()) as {
    data: { status: string; replies: Array<{ authorRole: string; authorName: string }> };
  };
  assert.equal(replyBody.data.status, "in_progress");
  assert.equal(replyBody.data.replies[0]?.authorRole, "admin");
  assert.equal(replyBody.data.replies[0]?.authorName, "Admin One");

  const closedReply = await fetch(`${baseUrl}/api/admin/tickets/${closedTicketId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Reply to closed ticket." }),
  });
  assert.equal(closedReply.status, 409);

  const missingReply = await fetch(`${baseUrl}/api/admin/tickets/${new ObjectId()}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Reply to missing ticket." }),
  });
  assert.equal(missingReply.status, 404);
});

test("support ticket serializers hide internal ownership and author identifiers", () => {
  const ticket: SupportTicketDocument = {
    _id: new ObjectId(),
    ticketReference: "PRC-SUP-SER",
    idempotencyKey: "secret-key",
    name: "Samira Example",
    email: "samira@example.com",
    subject: "Subject",
    message: "Message body",
    status: "open",
    patientId: new ObjectId(),
    replies: [
      {
        id: "reply-1",
        authorRole: "admin",
        authorId: "admin-secret-id",
        authorName: "Admin One",
        message: "Reply body",
        createdAt: new Date(),
      },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const admin = serializeAdminSupportTicket(ticket);
  assert.equal("idempotencyKey" in admin, false);
  assert.equal(admin.replies[0]?.authorRole, "admin");
  assert.equal("authorId" in (admin.replies[0] ?? {}), false);

  const patient = serializePatientSupportTicket(ticket);
  assert.equal("patientId" in patient, false);
  assert.equal("email" in patient, false);
  assert.equal("name" in patient, false);
  assert.equal("authorId" in (patient.replies[0] ?? {}), false);
});

test("appendSupportTicketReply returns not_found for missing tickets", async () => {
  const { db } = createMemoryDb();
  const result = await appendSupportTicketReply(db, new ObjectId(), {
    id: "reply-1",
    authorRole: "admin",
    authorId: "admin-1",
    authorName: "Admin One",
    message: "Hello",
    createdAt: new Date(),
  });
  assert.deepEqual(result, { error: "not_found" });
});
