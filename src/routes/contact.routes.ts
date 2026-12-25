import crypto from "node:crypto";
import { Router, type RequestHandler } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  appendSupportTicketReply,
  createSupportTicket,
  ensureSupportTicketIndexes,
  patientSupportTicketSchema,
  serializePatientSupportTicket,
  SUPPORT_TICKET_COLLECTION,
  supportTicketIdempotencyKeySchema,
  supportTicketReplySchema,
  supportTicketSubmissionSchema,
  SupportTicketIdempotencyConflictError,
  type SupportTicketDocument,
} from "../lib/support-tickets.js";
import {
  applyRateLimitPolicy,
  createIpRateLimitPolicy,
  getConfiguredRateLimitConfig,
} from "../lib/rate-limits.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

export interface ContactRouteDeps {
  getMongoConnection: typeof getMongoConnection;
  /** Production-এ requireAuth + requireRole("user"); test-এ stub inject করা যায়। */
  patientAuth?: RequestHandler[];
}

/**
 * Contact + patient support ticket router factory।
 * Factory আকারে রাখা হয়েছে যাতে isolated in-memory DB দিয়ে route-level test চলে।
 */
export function createContactRouter(deps: ContactRouteDeps): Router {
  const router = Router();
  const getConnection = deps.getMongoConnection;
  const patientAuth = deps.patientAuth ?? [requireAuth, requireRole("user")];

router.post("/tickets", privateNoStore, async (request, response, next) => {
  try {
    const idempotencyKey = supportTicketIdempotencyKeySchema.safeParse(
      request.get("Idempotency-Key"),
    );
    const parsed = supportTicketSubmissionSchema.safeParse(request.body);
    if (!idempotencyKey.success || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid support ticket request." });
      return;
    }

    const rateLimitConfig = getConfiguredRateLimitConfig();
    const rateLimitAllowed = await applyRateLimitPolicy(
      response,
      createIpRateLimitPolicy(request, "contact-ticket", rateLimitConfig.contactTicket),
    );
    if (!rateLimitAllowed) return;

    const { db } = await getConnection();
    const result = await createSupportTicket(db, idempotencyKey.data, parsed.data);
    response
      .status(result.replayed ? 200 : 201)
      .json({
        success: true,
        data: { ticketReference: result.ticketReference, status: result.status },
      });
  } catch (error) {
    if (error instanceof SupportTicketIdempotencyConflictError) {
      response.status(409).json({
        success: false,
        message: "This idempotency key was already used for a different request.",
      });
      return;
    }
    next(error);
  }
});

// ─────────────────────────────────────────────────────────────
// Authenticated patient support tickets — শুধু নিজের ticket দেখা/তৈরি/reply।
// Ownership filter সব query-তে server-side patientId দিয়ে হয়।
// ─────────────────────────────────────────────────────────────

router.get("/my-tickets", privateNoStore, ...patientAuth, async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getConnection();
    await ensureSupportTicketIndexes(db);
    const tickets = await db
      .collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION)
      .find({ patientId: new ObjectId(userId) })
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .toArray();

    response.json({
      success: true,
      data: tickets.map((ticket) => serializePatientSupportTicket(ticket)),
    });
  } catch (error) {
    next(error);
  }
});

router.post("/my-tickets", privateNoStore, ...patientAuth, async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const parsed = patientSupportTicketSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid support ticket request." });
      return;
    }

    const { db } = await getConnection();
    const user = await db
      .collection("user")
      .findOne({ _id: new ObjectId(userId) }, { projection: { name: 1, email: 1 } });
    if (!user || typeof user.email !== "string") {
      response.status(404).json({ success: false, message: "User account not found." });
      return;
    }

    // Name/email server-side user record থেকে নেওয়া হয় — client-controlled নয়।
    const result = await createSupportTicket(
      db,
      crypto.randomUUID(),
      {
        name: typeof user.name === "string" && user.name ? user.name : "Patient",
        email: user.email,
        subject: parsed.data.subject,
        message: parsed.data.message,
      },
      { patientId: new ObjectId(userId) },
    );

    response.status(201).json({
      success: true,
      data: { id: result.id, ticketReference: result.ticketReference, status: result.status },
    });
  } catch (error) {
    next(error);
  }
});

router.get("/my-tickets/:id", privateNoStore, ...patientAuth, async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    const id = request.params.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid support ticket ID." });
      return;
    }

    const { db } = await getConnection();
    await ensureSupportTicketIndexes(db);
    // Ownership filter — অন্য patient-এর ticket 404 (existence leak নয়)।
    const ticket = await db
      .collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION)
      .findOne({ _id: new ObjectId(id), patientId: new ObjectId(userId) });
    if (!ticket) {
      response.status(404).json({ success: false, message: "Support ticket not found." });
      return;
    }

    response.json({ success: true, data: serializePatientSupportTicket(ticket) });
  } catch (error) {
    next(error);
  }
});

router.post("/my-tickets/:id/replies", privateNoStore, ...patientAuth, async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    const id = request.params.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid support ticket ID." });
      return;
    }

    const parsed = supportTicketReplySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid support ticket reply." });
      return;
    }

    const { db } = await getConnection();
    const user = await db
      .collection("user")
      .findOne({ _id: new ObjectId(userId) }, { projection: { name: 1 } });
    const authorName = typeof user?.name === "string" && user.name ? user.name : "Patient";

    const result = await appendSupportTicketReply(
      db,
      new ObjectId(id),
      {
        id: new ObjectId().toHexString(),
        authorRole: "patient",
        authorId: userId,
        authorName,
        message: parsed.data.message,
        createdAt: new Date(),
      },
      // Patient reply-এ ticket আবার open হয়; ownership filter সহ।
      { nextStatus: "open", patientId: new ObjectId(userId) },
    );

    if ("error" in result) {
      response.status(result.error === "closed" ? 409 : 404).json({
        success: false,
        message:
          result.error === "closed"
            ? "Closed tickets cannot receive new replies."
            : "Support ticket not found.",
      });
      return;
    }

    response.status(201).json({ success: true, data: serializePatientSupportTicket(result.ticket) });
  } catch (error) {
    next(error);
  }
});

  return router;
}

export default createContactRouter({ getMongoConnection });
