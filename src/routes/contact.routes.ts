import { Router, type RequestHandler } from "express";

import { getMongoConnection } from "../config/database.js";
import {
  createSupportTicket,
  supportTicketIdempotencyKeySchema,
  supportTicketSubmissionSchema,
  SupportTicketIdempotencyConflictError,
} from "../lib/support-tickets.js";
import {
  applyRateLimitPolicy,
  createIpRateLimitPolicy,
  getConfiguredRateLimitConfig,
} from "../lib/rate-limits.js";

const router = Router();

const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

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

    const { db } = await getMongoConnection();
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

export default router;
