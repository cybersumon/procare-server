import express from "express";
import cors, { type CorsOptions } from "cors";
import { toNodeHandler } from "better-auth/node";

import { getAuth } from "./lib/auth.js";
import { getAuthConfig } from "./config/env.js";
import { createAuthRateLimitMiddleware } from "./lib/rate-limits.js";

import userRoutes from "./routes/user.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import doctorRoutes from "./routes/doctor.routes.js";
import slotRoutes from "./routes/slot.routes.js";
import schedulingRoutes from "./routes/scheduling.routes.js";
import financialRoutes from "./routes/financial.routes.js";
import appointmentRoutes from "./routes/appointment.routes.js";
import consultationRoutes from "./routes/consultation.routes.js";
import instantConsultationRoutes from "./routes/instant-consultation.routes.js";
import diagnosticRoutes from "./routes/diagnostic.routes.js";
import paymentRoutes from "./routes/payment.routes.js";
import analyticsRoutes from "./routes/analytics.routes.js";
import contactRoutes from "./routes/contact.routes.js";
import aiRoutes from "./routes/ai.routes.js";
import notificationRoutes from "./routes/notification.routes.js";
import operatorRoutes from "./routes/operator.routes.js";
import facilityRoutes from "./routes/facility.routes.js";
import homepageRoutes from "./routes/homepage.routes.js";
import wishlistRoutes from "./routes/wishlist.routes.js";
import medicalDocumentRoutes from "./routes/medical-document.routes.js";
import { errorHandler } from "./middleware/error.middleware.js";

const app = express();

// Express server information গোপন রাখা
app.disable("x-powered-by");

export function createCorsOptions(
  getClientUrl: () => string = () => getAuthConfig().CLIENT_URL,
): CorsOptions {
  return {
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }

      try {
        callback(null, origin === getClientUrl());
      } catch {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
    exposedHeaders: ["Retry-After"],
  };
}

// CORS Configuration
app.use(cors(createCorsOptions()));

// Better Auth Routes
// express.json() এর আগে এই route রাখতে হবে
app.use("/api/auth", createAuthRateLimitMiddleware());
app.all("/api/auth/*splat", async (request, response, next) => {
  try {
    const auth = await getAuth();

    await toNodeHandler(auth)(request, response);
  } catch (error) {
    next(error);
  }
});

// JSON এবং SSLCommerz form-urlencoded Request Parser
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Health Check API
app.get("/api/health", (_request, response) => {
  response.status(200).json({
    success: true,
    service: "ProCare API",
    status: "ok",
  });
});
// Protected User API Routes
app.use("/api/users", userRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/doctors", doctorRoutes);
app.use("/api/slots", slotRoutes);
app.use("/api/scheduling", schedulingRoutes);
app.use("/api/financial", financialRoutes);
app.use("/api/appointments", appointmentRoutes);
app.use("/api/consultations", consultationRoutes);
app.use("/api/instant-consultations", instantConsultationRoutes);
app.use("/api/diagnostics", diagnosticRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/operator", operatorRoutes);
app.use("/api/facilities", facilityRoutes);
app.use("/api/homepage", homepageRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/medical-documents", medicalDocumentRoutes);

// অজানা API endpoint handling
app.use((_request, response) => {
  response.status(404).json({
    success: false,
    message: "API endpoint not found.",
  });
});

// Global error handler সবশেষে থাকবে
app.use(errorHandler);


export default app;
