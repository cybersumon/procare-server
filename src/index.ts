import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";

import { getAuth } from "./lib/auth.js";
import { getAuthConfig } from "./config/env.js";

const app = express();

// Express server information গোপন রাখা
app.disable("x-powered-by");

// CORS Configuration
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }

      try {
        const { CLIENT_URL } = getAuthConfig();

        callback(null, origin === CLIENT_URL);
      } catch {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// Better Auth Routes
// express.json() এর আগে এই route রাখতে হবে
app.all("/api/auth/*splat", async (request, response, next) => {
  try {
    const auth = await getAuth();

    await toNodeHandler(auth)(request, response);
  } catch (error) {
    next(error);
  }
});

// JSON Request Parser
app.use(express.json());

// Health Check API
app.get("/api/health", (_request, response) => {
  response.status(200).json({
    success: true,
    service: "ProCare API",
    status: "ok",
  });
});

export default app;