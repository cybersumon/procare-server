import { Router, type RequestHandler } from "express";

import { getGeminiConfig, type GeminiConfig } from "../config/env.js";
import { getMongoConnection } from "../config/database.js";
import {
  aiTriageRequestSchema,
  containsObviousPersonalIdentifiers,
  createEmergencyTriageResponse,
  createProviderFallbackResponse,
  detectUrgentSignals,
  GeminiTriageProviderError,
  triageSymptoms,
} from "../lib/ai-triage.js";
import { reserveAiTriageQuota } from "../lib/ai-triage-quotas.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

router.post(
  "/triage",
  privateNoStore,
  requireAuth,
  requireRole("user"),
  async (request, response, next) => {
    const parsedRequest = aiTriageRequestSchema.safeParse(request.body);
    if (!parsedRequest.success) {
      response.status(400).json({ success: false, message: "Invalid symptom input." });
      return;
    }

    const authenticatedUser = request.authUser;
    if (!authenticatedUser) {
      response.status(401).json({
        success: false,
        message: "Authentication required.",
      });
      return;
    }

    if (detectUrgentSignals(parsedRequest.data.symptoms)) {
      response.status(200).json({
        success: true,
        data: createEmergencyTriageResponse(),
      });
      return;
    }

    if (containsObviousPersonalIdentifiers(parsedRequest.data.symptoms)) {
      response.status(400).json({
        success: false,
        message: "Remove personal identifiers and submit demo-only symptom text.",
      });
      return;
    }

    if (parsedRequest.data.demoDataConsent !== true) {
      response.status(400).json({
        success: false,
        message: "Explicit demo-data consent is required before AI processing.",
      });
      return;
    }

    let config: GeminiConfig;
    try {
      config = getGeminiConfig();
    } catch {
      response.status(503).json({
        success: false,
        message: "AI guidance is temporarily unavailable.",
        data: createProviderFallbackResponse(),
      });
      return;
    }

    if (!config.apiKey) {
      response.status(503).json({
        success: false,
        message: "AI guidance is not configured.",
        data: createProviderFallbackResponse(),
      });
      return;
    }

    try {
      const { client, db } = await getMongoConnection();
      const quotaAvailable = await reserveAiTriageQuota(
        client,
        db,
        authenticatedUser.id,
        config,
      );
      if (!quotaAvailable) {
        response.status(429).json({
          success: false,
          message: "Daily AI triage limit reached. Use manual specialist search.",
          data: createProviderFallbackResponse(),
        });
        return;
      }

      const data = await triageSymptoms(
        db,
        parsedRequest.data.symptoms,
        config,
      );

      response.json({
        success: true,
        data,
      });
    } catch (error) {
      if (error instanceof GeminiTriageProviderError) {
        response.status(503).json({
          success: false,
          message: "AI guidance is temporarily unavailable.",
          data: createProviderFallbackResponse(),
        });
        return;
      }
      next(error);
    }
  },
);

export default router;
