import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  buildDoctorRatingPipeline,
  buildOperatorAppointmentCountPipeline,
  buildOperatorMonthlyPipeline,
  buildVerifiedRevenuePipeline,
  normalizeAggregateCount,
  normalizeRatingSummary,
  normalizeVerifiedRevenue,
} from "../lib/analytics.js";
import { APPOINTMENT_COLLECTION, ensureAppointmentIndexes } from "../lib/appointments.js";
import { DOCTOR_COLLECTION, ensureDoctorIndexes } from "../lib/doctor-verification.js";
import { ensurePaymentIndexes, PAYMENT_COLLECTION, PAYMENT_CURRENCY } from "../lib/payments.js";
import { ensureReviewIndexes, REVIEW_COLLECTION } from "../lib/reviews.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

router.get(
  "/operator",
  requireAuth,
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const userId = request.authUser?.id;
      if (!userId || !ObjectId.isValid(userId)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const doctorUserId = new ObjectId(userId);
      const { db } = await getMongoConnection();
      await Promise.all([
        ensureAppointmentIndexes(db),
        ensureDoctorIndexes(db),
        ensurePaymentIndexes(db),
        ensureReviewIndexes(db),
      ]);

      const doctor = await db.collection(DOCTOR_COLLECTION).findOne(
        {
          userId: doctorUserId,
          verificationStatus: "approved",
          verifiedBadge: true,
        },
        { projection: { _id: 1 } },
      );
      if (!doctor) {
        response.status(403).json({ success: false, message: "Verified active doctor profile required." });
        return;
      }

      const doctorId = doctor._id;
      const [appointmentCounts, monthly, revenueRows, ratingRows] = await Promise.all([
        db
          .collection(APPOINTMENT_COLLECTION)
          .aggregate(buildOperatorAppointmentCountPipeline(doctorUserId))
          .toArray(),
        db
          .collection(APPOINTMENT_COLLECTION)
          .aggregate(buildOperatorMonthlyPipeline(doctorUserId))
          .toArray(),
        db
          .collection(PAYMENT_COLLECTION)
          .aggregate(buildVerifiedRevenuePipeline({ doctorId, doctorUserId }))
          .toArray(),
        db
          .collection(REVIEW_COLLECTION)
          .aggregate(buildDoctorRatingPipeline(doctorId))
          .toArray(),
      ]);

      const revenue = normalizeVerifiedRevenue(revenueRows);
      const rating = normalizeRatingSummary(ratingRows);
      response
        .set("Cache-Control", "private, no-store")
        .json({
          success: true,
          data: {
            totalAppointments: normalizeAggregateCount(appointmentCounts),
            revenue: revenue.revenue,
            currency: PAYMENT_CURRENCY,
            paidAppointmentCount: revenue.paidAppointmentCount,
            monthly,
            averageRating: rating.averageRating,
            reviewCount: rating.reviewCount,
          },
        });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
