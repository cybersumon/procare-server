import { ObjectId, type Document } from "mongodb";

import { APPOINTMENT_COLLECTION } from "./appointments.js";
import { DOCTOR_COLLECTION } from "./doctor-verification.js";
import { PAYMENT_CURRENCY } from "./payments.js";

export function buildVerifiedRevenuePipeline(scope?: {
  doctorId?: ObjectId;
  doctorUserId?: ObjectId;
}): Document[] {
  const paymentMatch: Document = {
    paymentStatus: "paid",
    currency: PAYMENT_CURRENCY,
    reconciliationRequired: { $ne: true },
    validatedAt: { $type: "date" },
    valId: { $type: "string", $ne: "" },
    amount: { $type: "number", $gt: 0 },
  };
  if (scope?.doctorId) paymentMatch.doctorId = scope.doctorId;

  const pipeline: Document[] = [
    { $match: paymentMatch },
    {
      $lookup: {
        from: APPOINTMENT_COLLECTION,
        localField: "appointmentId",
        foreignField: "_id",
        as: "_appointment",
      },
    },
    { $unwind: "$_appointment" },
    {
      $match: {
        $expr: {
          $and: [
            { $eq: ["$_appointment.doctorId", "$doctorId"] },
            { $eq: ["$_appointment.patientId", "$patientId"] },
          ],
        },
      },
    },
  ];

  if (scope?.doctorUserId && scope.doctorId) {
    pipeline.push({
      $match: {
        "_appointment.doctorUserId": scope.doctorUserId,
        "_appointment.doctorId": scope.doctorId,
      },
    });
  }

  pipeline.push(
    { $sort: { validatedAt: 1, _id: 1 } },
    { $group: { _id: "$appointmentId", amount: { $first: "$amount" } } },
    {
      $group: {
        _id: null,
        revenue: { $sum: "$amount" },
        paidAppointmentCount: { $sum: 1 },
      },
    },
    { $project: { _id: 0, revenue: 1, paidAppointmentCount: 1 } },
  );

  return pipeline;
}

export function buildOperatorAppointmentCountPipeline(doctorUserId: ObjectId): Document[] {
  return [
    { $match: { doctorUserId } },
    { $count: "total" },
  ];
}

export function buildOperatorMonthlyPipeline(doctorUserId: ObjectId): Document[] {
  return [
    { $match: { doctorUserId, startAt: { $type: "date" } } },
    {
      $group: {
        _id: {
          $dateToString: {
            format: "%Y-%m",
            date: "$startAt",
            timezone: "Asia/Dhaka",
          },
        },
        total: { $sum: 1 },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
        confirmed: { $sum: { $cond: [{ $eq: ["$status", "confirmed"] }, 1, 0] } },
        inProgress: { $sum: { $cond: [{ $eq: ["$status", "in_progress"] }, 1, 0] } },
        completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
    {
      $project: {
        _id: 0,
        month: "$_id",
        total: 1,
        pending: 1,
        confirmed: 1,
        inProgress: 1,
        completed: 1,
        cancelled: 1,
      },
    },
  ];
}

export function buildDoctorRatingPipeline(doctorId: ObjectId): Document[] {
  return [
    {
      $match: {
        doctorId,
        rating: { $type: "number", $gte: 1, $lte: 5 },
      },
    },
    {
      $group: {
        _id: null,
        averageRating: { $avg: "$rating" },
        reviewCount: { $sum: 1 },
      },
    },
    { $project: { _id: 0, averageRating: 1, reviewCount: 1 } },
  ];
}

export function buildAdminActiveAppointmentPipeline(now: Date): Document[] {
  return [
    {
      $match: {
        $or: [
          { status: "pending", holdExpiresAt: { $gt: now } },
          { status: { $in: ["confirmed", "in_progress"] } },
        ],
      },
    },
    { $count: "total" },
  ];
}

export function buildAdminTopSpecialtiesPipeline(now: Date): Document[] {
  return [
    {
      $match: {
        $or: [
          { status: { $in: ["confirmed", "in_progress", "completed"] } },
          { status: "pending", holdExpiresAt: { $gt: now } },
        ],
      },
    },
    {
      $lookup: {
        from: DOCTOR_COLLECTION,
        localField: "doctorId",
        foreignField: "_id",
        as: "_doctor",
      },
    },
    { $unwind: "$_doctor" },
    {
      $match: {
        "_doctor.verificationStatus": "approved",
        "_doctor.verifiedBadge": true,
      },
    },
    {
      $lookup: {
        from: "user",
        localField: "_doctor.userId",
        foreignField: "_id",
        as: "_account",
      },
    },
    { $unwind: "$_account" },
    {
      $match: {
        "_account.role": { $in: ["doctor", "operator"] },
        $or: [
          { "_account.accountStatus": "active" },
          { "_account.accountStatus": { $exists: false } },
        ],
      },
    },
    {
      $group: {
        _id: "$_doctor.specialty",
        appointmentCount: { $sum: 1 },
      },
    },
    { $sort: { appointmentCount: -1, _id: 1 } },
    { $limit: 5 },
    { $project: { _id: 0, specialty: "$_id", appointmentCount: 1 } },
  ];
}

// Facility dashboard — নির্দিষ্ট facility-র appointment ও verified revenue।
export function buildFacilityAppointmentCountPipeline(facilityId: ObjectId): Document[] {
  return [
    { $match: { facilityId } },
    { $count: "total" },
  ];
}

export function buildFacilityMonthlyPipeline(facilityId: ObjectId): Document[] {
  return [
    { $match: { facilityId, startAt: { $type: "date" } } },
    {
      $group: {
        _id: {
          $dateToString: {
            format: "%Y-%m",
            date: "$startAt",
            timezone: "Asia/Dhaka",
          },
        },
        total: { $sum: 1 },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
        confirmed: { $sum: { $cond: [{ $eq: ["$status", "confirmed"] }, 1, 0] } },
        inProgress: { $sum: { $cond: [{ $eq: ["$status", "in_progress"] }, 1, 0] } },
        completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
    {
      $project: {
        _id: 0,
        month: "$_id",
        total: 1,
        pending: 1,
        confirmed: 1,
        inProgress: 1,
        completed: 1,
        cancelled: 1,
      },
    },
  ];
}

export function buildFacilityRevenuePipeline(facilityId: ObjectId): Document[] {
  return [
    {
      $match: {
        facilityId,
        paymentStatus: "paid",
        currency: PAYMENT_CURRENCY,
        reconciliationRequired: { $ne: true },
        validatedAt: { $type: "date" },
        valId: { $type: "string", $ne: "" },
        amount: { $type: "number", $gt: 0 },
      },
    },
    { $sort: { validatedAt: 1, _id: 1 } },
    { $group: { _id: "$appointmentId", amount: { $first: "$amount" } } },
    {
      $group: {
        _id: null,
        revenue: { $sum: "$amount" },
        paidAppointmentCount: { $sum: 1 },
      },
    },
    { $project: { _id: 0, revenue: 1, paidAppointmentCount: 1 } },
  ];
}

export function normalizeAggregateCount(rows: readonly Document[]): number {
  const total = rows[0]?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

export function normalizeVerifiedRevenue(rows: readonly Document[]): {
  revenue: number;
  paidAppointmentCount: number;
} {
  const revenue = rows[0]?.revenue;
  const paidAppointmentCount = rows[0]?.paidAppointmentCount;
  return {
    revenue: typeof revenue === "number" && Number.isFinite(revenue) ? revenue : 0,
    paidAppointmentCount:
      typeof paidAppointmentCount === "number" && Number.isFinite(paidAppointmentCount)
        ? paidAppointmentCount
        : 0,
  };
}

export function normalizeRatingSummary(rows: readonly Document[]): {
  averageRating: number | null;
  reviewCount: number;
} {
  const averageRating = rows[0]?.averageRating;
  const reviewCount = rows[0]?.reviewCount;
  return {
    averageRating: typeof averageRating === "number" && Number.isFinite(averageRating) ? averageRating : null,
    reviewCount: typeof reviewCount === "number" && Number.isFinite(reviewCount) ? reviewCount : 0,
  };
}
