import crypto from "node:crypto";
import { MongoServerError, ObjectId, type Db } from "mongodb";
import { z } from "zod";

export const SUPPORT_TICKET_COLLECTION = "support_tickets";

export const supportTicketSubmissionSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(254),
    subject: z.string().trim().min(3).max(120),
    message: z.string().trim().min(10).max(5000),
  })
  .strict();

export const supportTicketIdempotencyKeySchema = z.string().uuid();

export const supportTicketStatusSchema = z
  .object({
    status: z.enum(["open", "in_progress", "resolved", "closed"]),
  })
  .strict();

export const supportTicketListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(["open", "in_progress", "resolved", "closed"]).optional(),
});

/** Patient-owned ticket creation — name/email server-side user record থেকে নেওয়া হয়। */
export const patientSupportTicketSchema = z
  .object({
    subject: z.string().trim().min(3).max(120),
    message: z.string().trim().min(10).max(5000),
  })
  .strict();

/** Reply message — খালি বা অতিরিক্ত লম্বা message প্রতিরোধ করে। */
export const supportTicketReplySchema = z
  .object({
    message: z.string().trim().min(1).max(2000),
  })
  .strict();

export class SupportTicketIdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used for a different request.");
    this.name = "SupportTicketIdempotencyConflictError";
  }
}

export interface SupportTicketReply {
  id: string;
  authorRole: "patient" | "admin";
  authorId: string;
  authorName: string;
  message: string;
  createdAt: Date;
}

export interface SupportTicketDocument {
  _id: ObjectId;
  ticketReference: string;
  idempotencyKey: string;
  name: string;
  email: string;
  subject: string;
  message: string;
  status: "open" | "in_progress" | "resolved" | "closed";
  /** Authenticated patient-এর ticket হলে তার user ID; anonymous contact form হলে null। */
  patientId?: ObjectId | null;
  /** Persisted conversation replies (patient ও admin)। */
  replies?: SupportTicketReply[];
  createdAt: Date;
  updatedAt: Date;
}

let supportTicketIndexesPromise: Promise<void> | undefined;

export function ensureSupportTicketIndexes(db: Db): Promise<void> {
  supportTicketIndexesPromise ??= Promise.all([
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ ticketReference: 1 }, { unique: true }),
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ idempotencyKey: 1 }, { unique: true }),
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ status: 1, createdAt: -1, _id: -1 }),
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ patientId: 1, createdAt: -1, _id: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      supportTicketIndexesPromise = undefined;
      throw error;
    });

  return supportTicketIndexesPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    (error instanceof MongoServerError && error.code === 11000) ||
    (error instanceof Error && "code" in error && error.code === 11000)
  );
}

function sameSubmission(
  ticket: SupportTicketDocument,
  input: z.infer<typeof supportTicketSubmissionSchema>,
): boolean {
  return (
    ticket.name === input.name &&
    ticket.email === input.email &&
    ticket.subject === input.subject &&
    ticket.message === input.message
  );
}

function createTicketReference(): string {
  return `PRC-SUP-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
}

export async function createSupportTicket(
  db: Db,
  idempotencyKey: string,
  input: z.infer<typeof supportTicketSubmissionSchema>,
  options: { patientId?: ObjectId | null } = {},
): Promise<{
  id: string;
  ticketReference: string;
  status: SupportTicketDocument["status"];
  replayed: boolean;
}> {
  await ensureSupportTicketIndexes(db);

  const tickets = db.collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION);
  const existing = await tickets.findOne({ idempotencyKey });
  if (existing) {
    if (!sameSubmission(existing, input)) throw new SupportTicketIdempotencyConflictError();
    return {
      id: String(existing._id),
      ticketReference: existing.ticketReference,
      status: existing.status,
      replayed: true,
    };
  }

  const now = new Date();
  const ticket: SupportTicketDocument = {
    _id: new ObjectId(),
    ticketReference: createTicketReference(),
    idempotencyKey,
    ...input,
    status: "open",
    patientId: options.patientId ?? null,
    replies: [],
    createdAt: now,
    updatedAt: now,
  };

  try {
    await tickets.insertOne(ticket);
    return {
      id: String(ticket._id),
      ticketReference: ticket.ticketReference,
      status: ticket.status,
      replayed: false,
    };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const concurrentTicket = await tickets.findOne({ idempotencyKey });
    if (!concurrentTicket) throw error;
    if (!sameSubmission(concurrentTicket, input)) throw new SupportTicketIdempotencyConflictError();
    return {
      id: String(concurrentTicket._id),
      ticketReference: concurrentTicket.ticketReference,
      status: concurrentTicket.status,
      replayed: true,
    };
  }
}

export function serializeSupportTicketReply(reply: SupportTicketReply) {
  return {
    id: reply.id,
    authorRole: reply.authorRole,
    authorName: reply.authorName,
    message: reply.message,
    createdAt: reply.createdAt,
  };
}

export function serializeAdminSupportTicket(ticket: SupportTicketDocument) {
  return {
    id: String(ticket._id),
    ticketReference: ticket.ticketReference,
    name: ticket.name,
    email: ticket.email,
    subject: ticket.subject,
    message: ticket.message,
    status: ticket.status,
    patientId: ticket.patientId ? String(ticket.patientId) : null,
    replies: (ticket.replies ?? []).map(serializeSupportTicketReply),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

/** Patient-facing serializer — শুধু নিজের ticket-এর নিরাপদ field, authorId গোপন। */
export function serializePatientSupportTicket(ticket: SupportTicketDocument) {
  return {
    id: String(ticket._id),
    ticketReference: ticket.ticketReference,
    subject: ticket.subject,
    message: ticket.message,
    status: ticket.status,
    replies: (ticket.replies ?? []).map(serializeSupportTicketReply),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

/**
 * Persisted reply যোগ করে। Closed ticket-এ reply নিষিদ্ধ (atomic filter)।
 * `nextStatus` দিলে একই update-এ status বদলায় (patient reply → open, admin reply → in_progress)।
 */
export async function appendSupportTicketReply(
  db: Db,
  ticketId: ObjectId,
  reply: SupportTicketReply,
  options: { nextStatus?: SupportTicketDocument["status"]; patientId?: ObjectId } = {},
): Promise<
  | { ticket: SupportTicketDocument }
  | { error: "not_found" | "closed" }
> {
  await ensureSupportTicketIndexes(db);
  const tickets = db.collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION);
  const setFields: Record<string, unknown> = { updatedAt: reply.createdAt };
  if (options.nextStatus) setFields.status = options.nextStatus;

  // Ownership filter (patientId) থাকলে অন্য patient-এর ticket-এ reply কখনো যাবে না।
  const filter: Record<string, unknown> = { _id: ticketId, status: { $ne: "closed" } };
  if (options.patientId) filter.patientId = options.patientId;

  const updated = await tickets.findOneAndUpdate(
    filter,
    { $push: { replies: reply }, $set: setFields },
    { returnDocument: "after" },
  );
  if (updated) return { ticket: updated };

  const existing = await tickets.findOne(
    { _id: ticketId, ...(options.patientId ? { patientId: options.patientId } : {}) },
    { projection: { status: 1 } },
  );
  return { error: existing ? "closed" : "not_found" };
}
