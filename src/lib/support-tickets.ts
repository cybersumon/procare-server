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

export class SupportTicketIdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key was already used for a different request.");
    this.name = "SupportTicketIdempotencyConflictError";
  }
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
  createdAt: Date;
  updatedAt: Date;
}

let supportTicketIndexesPromise: Promise<void> | undefined;

export function ensureSupportTicketIndexes(db: Db): Promise<void> {
  supportTicketIndexesPromise ??= Promise.all([
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ ticketReference: 1 }, { unique: true }),
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ idempotencyKey: 1 }, { unique: true }),
    db.collection(SUPPORT_TICKET_COLLECTION).createIndex({ status: 1, createdAt: -1, _id: -1 }),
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
): Promise<{ ticketReference: string; status: SupportTicketDocument["status"]; replayed: boolean }> {
  await ensureSupportTicketIndexes(db);

  const tickets = db.collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION);
  const existing = await tickets.findOne({ idempotencyKey });
  if (existing) {
    if (!sameSubmission(existing, input)) throw new SupportTicketIdempotencyConflictError();
    return { ticketReference: existing.ticketReference, status: existing.status, replayed: true };
  }

  const now = new Date();
  const ticket: SupportTicketDocument = {
    _id: new ObjectId(),
    ticketReference: createTicketReference(),
    idempotencyKey,
    ...input,
    status: "open",
    createdAt: now,
    updatedAt: now,
  };

  try {
    await tickets.insertOne(ticket);
    return { ticketReference: ticket.ticketReference, status: ticket.status, replayed: false };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const concurrentTicket = await tickets.findOne({ idempotencyKey });
    if (!concurrentTicket) throw error;
    if (!sameSubmission(concurrentTicket, input)) throw new SupportTicketIdempotencyConflictError();
    return {
      ticketReference: concurrentTicket.ticketReference,
      status: concurrentTicket.status,
      replayed: true,
    };
  }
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
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}
