import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import {
  buildAdminActiveAppointmentPipeline,
  buildAdminTopSpecialtiesPipeline,
  buildDoctorRatingPipeline,
  buildOperatorAppointmentCountPipeline,
  buildOperatorMonthlyPipeline,
  buildVerifiedRevenuePipeline,
  normalizeAggregateCount,
  normalizeRatingSummary,
  normalizeVerifiedRevenue,
} from "../src/lib/analytics.js";
import { APPOINTMENT_COLLECTION } from "../src/lib/appointments.js";
import { DOCTOR_COLLECTION } from "../src/lib/doctor-verification.js";

test("verified revenue counts each own paid appointment once and excludes unverified payments", () => {
  const doctorId = new ObjectId();
  const doctorUserId = new ObjectId();
  const pipeline = buildVerifiedRevenuePipeline({ doctorId, doctorUserId });
  const paymentMatch = pipeline[0]?.$match as Record<string, unknown>;

  assert.deepEqual(paymentMatch, {
    paymentStatus: "paid",
    currency: "BDT",
    reconciliationRequired: { $ne: true },
    validatedAt: { $type: "date" },
    valId: { $type: "string", $ne: "" },
    amount: { $type: "number", $gt: 0 },
    doctorId,
  });
  assert.deepEqual(pipeline[1]?.$lookup, {
    from: APPOINTMENT_COLLECTION,
    localField: "appointmentId",
    foreignField: "_id",
    as: "_appointment",
  });
  assert.deepEqual(pipeline[4]?.$match, {
    "_appointment.doctorUserId": doctorUserId,
    "_appointment.doctorId": doctorId,
  });
  assert.deepEqual(pipeline[6]?.$group, {
    _id: "$appointmentId",
    amount: { $first: "$amount" },
  });
  assert.deepEqual(pipeline[7]?.$group, {
    _id: null,
    revenue: { $sum: "$amount" },
    paidAppointmentCount: { $sum: 1 },
  });
  assert.deepEqual(normalizeVerifiedRevenue([{ revenue: 1400, paidAppointmentCount: 2 }]), {
    revenue: 1400,
    paidAppointmentCount: 2,
  });
  assert.deepEqual(normalizeVerifiedRevenue([]), { revenue: 0, paidAppointmentCount: 0 });

  const platformPipeline = buildVerifiedRevenuePipeline();
  assert.deepEqual(platformPipeline[0]?.$match, {
    paymentStatus: "paid",
    currency: "BDT",
    reconciliationRequired: { $ne: true },
    validatedAt: { $type: "date" },
    valId: { $type: "string", $ne: "" },
    amount: { $type: "number", $gt: 0 },
  });
  assert.equal(platformPipeline[1]?.$lookup?.from, APPOINTMENT_COLLECTION);
  assert.equal(platformPipeline.some((stage) => stage.$group?._id === "$appointmentId"), true);
});

test("operator appointments, Dhaka monthly volume, and ratings are filtered to the assigned doctor", () => {
  const doctorUserId = new ObjectId();
  const doctorId = new ObjectId();
  const countPipeline = buildOperatorAppointmentCountPipeline(doctorUserId);
  assert.deepEqual(countPipeline[0]?.$match, { doctorUserId });
  assert.deepEqual(normalizeAggregateCount([{ total: 3 }]), 3);
  assert.equal(normalizeAggregateCount([]), 0);

  const monthlyPipeline = buildOperatorMonthlyPipeline(doctorUserId);
  assert.deepEqual(monthlyPipeline[0]?.$match, {
    doctorUserId,
    startAt: { $type: "date" },
  });
  assert.deepEqual(monthlyPipeline[1]?.$group?._id, {
    $dateToString: {
      format: "%Y-%m",
      date: "$startAt",
      timezone: "Asia/Dhaka",
    },
  });
  assert.deepEqual(monthlyPipeline[1]?.$group?.total, { $sum: 1 });

  const ratingPipeline = buildDoctorRatingPipeline(doctorId);
  assert.deepEqual(ratingPipeline[0]?.$match, {
    doctorId,
    rating: { $type: "number", $gte: 1, $lte: 5 },
  });
  assert.deepEqual(ratingPipeline[1]?.$group, {
    _id: null,
    averageRating: { $avg: "$rating" },
    reviewCount: { $sum: 1 },
  });
  assert.deepEqual(normalizeRatingSummary([{ averageRating: 4.5, reviewCount: 2 }]), {
    averageRating: 4.5,
    reviewCount: 2,
  });
  assert.deepEqual(normalizeRatingSummary([]), { averageRating: null, reviewCount: 0 });
});

test("admin appointment totals and top specialties exclude expired pending and ineligible doctors", () => {
  const now = new Date("2026-12-22T00:00:00.000Z");
  const activePipeline = buildAdminActiveAppointmentPipeline(now);
  assert.deepEqual(activePipeline[0]?.$match, {
    $or: [
      { status: "pending", holdExpiresAt: { $gt: now } },
      { status: { $in: ["confirmed", "in_progress"] } },
    ],
  });
  assert.deepEqual(buildAdminActiveAppointmentPipeline(now)[1], { $count: "total" });

  const topPipeline = buildAdminTopSpecialtiesPipeline(now);
  assert.deepEqual(topPipeline[0]?.$match, {
    $or: [
      { status: { $in: ["confirmed", "in_progress", "completed"] } },
      { status: "pending", holdExpiresAt: { $gt: now } },
    ],
  });
  assert.equal(topPipeline[1]?.$lookup?.from, DOCTOR_COLLECTION);
  assert.deepEqual(topPipeline[3]?.$match, {
    "_doctor.verificationStatus": "approved",
    "_doctor.verifiedBadge": true,
  });
  assert.equal(topPipeline[4]?.$lookup?.from, "user");
  assert.deepEqual(topPipeline[6]?.$match, {
    "_account.role": { $in: ["doctor", "operator"] },
    $or: [
      { "_account.accountStatus": "active" },
      { "_account.accountStatus": { $exists: false } },
    ],
  });
  assert.deepEqual(topPipeline[7]?.$group, {
    _id: "$_doctor.specialty",
    appointmentCount: { $sum: 1 },
  });
  assert.deepEqual(topPipeline[8]?.$sort, { appointmentCount: -1, _id: 1 });
  assert.deepEqual(topPipeline[9], { $limit: 5 });
});
