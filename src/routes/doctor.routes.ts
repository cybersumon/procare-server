import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  buildPublicDoctorMatch,
  canSubmitApplication,
  DOCTOR_COLLECTION,
  doctorApplicationSchema,
  doctorProfileUpdateSchema,
  ensureDoctorIndexes,
  getPublicDoctorSort,
  publicDoctorAccountEligibilityStages,
  publicDoctorProjection,
  publicDoctorQuerySchema,
  publicDoctorReviewStatsStages,
} from "../lib/doctor-verification.js";
import {
  ensureReviewIndexes,
  publicReviewQuerySchema,
  type PublicReviewDocument,
  REVIEW_COLLECTION,
  serializePublicReview,
} from "../lib/reviews.js";
import {
  ensureScheduleIndexes,
  getTodayDhakaDate,
  SCHEDULE_COLLECTION,
  slotDateQuerySchema,
} from "../lib/slots.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

// কেবল approved, verified ও active ডাক্তারদেরই public directory-তে দেখাই।
router.get("/", async (request, response, next) => {
  try {
    const parsed = publicDoctorQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid doctor query." });
      return;
    }

    const { page, limit, sort } = parsed.data;
    const { db } = await getMongoConnection();
    await Promise.all([ensureDoctorIndexes(db), ensureReviewIndexes(db)]);

    const match = buildPublicDoctorMatch(parsed.data);
    const basePipeline = [
      { $match: match },
      ...publicDoctorAccountEligibilityStages(),
    ];

    const [items, countResult] = await Promise.all([
      db
        .collection(DOCTOR_COLLECTION)
        .aggregate([
          ...basePipeline,
          ...publicDoctorReviewStatsStages(),
          { $sort: getPublicDoctorSort(sort) },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $project: publicDoctorProjection },
        ])
        .toArray(),
      db
        .collection(DOCTOR_COLLECTION)
        .aggregate([...basePipeline, { $count: "total" }])
        .toArray(),
    ]);

    const total = typeof countResult[0]?.total === "number" ? countResult[0].total : 0;
    response.json({ success: true, data: items, total, page, limit });
  } catch (error) {
    next(error);
  }
});

// আবেদনকারী নিজের আবেদনের বর্তমান অবস্থা ও কারণ দেখতে পারবেন।
router.get("/me/application", requireAuth, async (request, response, next) => {
  try {
    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureDoctorIndexes(db);

    const application = await db.collection(DOCTOR_COLLECTION).findOne({
      userId: new ObjectId(userId),
    });

    if (!application) {
      response.status(404).json({ success: false, message: "Doctor application not found." });
      return;
    }

    const { _id, userId: ownerId, reviewedBy, ...fields } = application;
    response.json({
      success: true,
      data: {
        id: String(_id),
        userId: String(ownerId),
        reviewedBy: reviewedBy ? String(reviewedBy) : null,
        ...fields,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Public feedback exposes only patient-submitted rating text and date for eligible doctors.
router.get("/:id/reviews", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsedQuery = publicReviewQuerySchema.safeParse(request.query);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsedQuery.success) {
      response.status(400).json({ success: false, message: "Invalid doctor review query." });
      return;
    }

    const doctorId = new ObjectId(id);
    const { page, limit } = parsedQuery.data;
    const { db } = await getMongoConnection();
    await Promise.all([ensureDoctorIndexes(db), ensureReviewIndexes(db)]);

    const [eligibleDoctor] = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        { $match: { _id: doctorId, verificationStatus: "approved", verifiedBadge: true } },
        ...publicDoctorAccountEligibilityStages(),
        { $project: { _id: 1 } },
      ])
      .toArray();

    if (!eligibleDoctor) {
      response.status(404).json({ success: false, message: "Doctor not found." });
      return;
    }

    const [reviews, total] = await Promise.all([
      db
        .collection(REVIEW_COLLECTION)
        .find({ doctorId })
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .project<PublicReviewDocument>({ rating: 1, feedback: 1, createdAt: 1 })
        .toArray(),
      db.collection(REVIEW_COLLECTION).countDocuments({ doctorId }),
    ]);

    response.json({
      success: true,
      data: reviews.map(serializePublicReview),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

// Public single doctor profile — অযোগ্য বা suspended ডাক্তার 404 পাবে।
router.get("/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid doctor ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await Promise.all([ensureDoctorIndexes(db), ensureReviewIndexes(db)]);

    const [doctor] = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        {
          $match: {
            _id: new ObjectId(id),
            verificationStatus: "approved",
            verifiedBadge: true,
          },
        },
        ...publicDoctorAccountEligibilityStages(),
        ...publicDoctorReviewStatsStages(),
        { $project: publicDoctorProjection },
      ])
      .toArray();

    if (!doctor) {
      response.status(404).json({ success: false, message: "Doctor not found." });
      return;
    }

    response.json({ success: true, data: doctor });
  } catch (error) {
    next(error);
  }
});

// কেবল eligible active ডাক্তারের ভবিষ্যতের available slot public-এ দেখাই।
router.get("/:id/slots", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsedQuery = slotDateQuerySchema.safeParse(request.query);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsedQuery.success) {
      response.status(400).json({ success: false, message: "Invalid doctor slot query." });
      return;
    }

    const doctorObjectId = new ObjectId(id);
    const { db } = await getMongoConnection();
    await Promise.all([ensureDoctorIndexes(db), ensureScheduleIndexes(db)]);

    const [eligibleDoctor] = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        {
          $match: {
            _id: doctorObjectId,
            verificationStatus: "approved",
            verifiedBadge: true,
          },
        },
        {
          $lookup: {
            from: "user",
            localField: "userId",
            foreignField: "_id",
            as: "account",
          },
        },
        { $unwind: "$account" },
        {
          $match: {
            "account.role": { $in: ["doctor", "operator"] },
            $or: [
              { "account.accountStatus": "active" },
              { "account.accountStatus": { $exists: false } },
            ],
          },
        },
        { $project: { _id: 1 } },
      ])
      .toArray();

    if (!eligibleDoctor) {
      response.status(404).json({ success: false, message: "Doctor not found." });
      return;
    }

    const now = new Date();
    const todayDhaka = getTodayDhakaDate(now);
    const scheduleFilter: Record<string, unknown> = {
      doctorId: doctorObjectId,
      localDate: { $gte: todayDhaka },
    };

    if (parsedQuery.data.localDate) {
      scheduleFilter.localDate = parsedQuery.data.localDate;
    } else if (parsedQuery.data.from || parsedQuery.data.to) {
      const range: Record<string, string> = { $gte: todayDhaka };
      if (parsedQuery.data.from && parsedQuery.data.from > todayDhaka) range.$gte = parsedQuery.data.from;
      if (parsedQuery.data.to) range.$lte = parsedQuery.data.to;
      scheduleFilter.localDate = range;
    }

    const schedules = await db
      .collection(SCHEDULE_COLLECTION)
      .find(scheduleFilter)
      .sort({ localDate: 1 })
      .toArray();

    const availableSlots = schedules.flatMap((schedule) => {
      const slotsList = Array.isArray(schedule.slots) ? schedule.slots : [];
      return slotsList
        .filter((slot): slot is Record<string, unknown> => {
          if (typeof slot !== "object" || slot === null) return false;
          const startAt = slot.startAt instanceof Date ? slot.startAt : new Date(String(slot.startAt));
          if (Number.isNaN(startAt.getTime()) || startAt.getTime() <= now.getTime()) return false;
          if (slot.state === "available") return true;
          if (slot.state === "held" && slot.expiresAt) {
            const expiresAt = slot.expiresAt instanceof Date ? slot.expiresAt : new Date(String(slot.expiresAt));
            return !Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() <= now.getTime();
          }
          return false;
        })
        .map((slot) => ({
          slotId: slot.slotId,
          localDate: schedule.localDate,
          start: slot.start,
          end: slot.end,
          startAt: slot.startAt,
          endAt: slot.endAt,
          fee: slot.fee,
          mode: slot.mode,
          state: "available" as const,
        }));
    });

    response.json({ success: true, data: availableSlots });
  } catch (error) {
    next(error);
  }
});

// নতুন আবেদন বা rejected আবেদনের পুনঃজমা (admin বা duplicate আবেদন ব্লকড)।
router.post(
  "/apply",
  requireAuth,
  requireRole("user", "doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = doctorApplicationSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid application payload." });
        return;
      }

      const authUser = request.authUser;
      if (!authUser || !ObjectId.isValid(authUser.id)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const userObjectId = new ObjectId(authUser.id);
      const { db } = await getMongoConnection();
      await ensureDoctorIndexes(db);

      const userDoc = await db.collection("user").findOne(
        { _id: userObjectId },
        { projection: { name: 1 } },
      );

      const doctors = db.collection(DOCTOR_COLLECTION);
      const existing = await doctors.findOne(
        { userId: userObjectId },
        { projection: { verificationStatus: 1 } },
      );

      if (existing && !canSubmitApplication(existing.verificationStatus as string | undefined)) {
        response.status(409).json({
          success: false,
          message: "A pending or approved doctor application already exists.",
        });
        return;
      }

      const now = new Date();
      const applicationFields = {
        name: typeof userDoc?.name === "string" && userDoc.name.trim() ? userDoc.name.trim() : authUser.email,
        specialty: parsed.data.specialty,
        clinic: parsed.data.clinic,
        city: parsed.data.city,
        qualifications: parsed.data.qualifications,
        registrationNumber: parsed.data.registrationNumber,
        consultationFee: parsed.data.consultationFee,
        credentialDocument: parsed.data.credentialDocument,
        ...(parsed.data.avatarUrl ? { avatarUrl: parsed.data.avatarUrl } : {}),
        ...(parsed.data.bio !== undefined ? { bio: parsed.data.bio } : {}),
        ...(parsed.data.experienceYears !== undefined ? { experienceYears: parsed.data.experienceYears } : {}),
        ...(parsed.data.languages !== undefined ? { languages: parsed.data.languages } : {}),
        ...(parsed.data.conditionsTreated !== undefined ? { conditionsTreated: parsed.data.conditionsTreated } : {}),
        verificationStatus: "pending" as const,
        verifiedBadge: false,
        rejectionReason: null,
        reviewedBy: null,
        reviewedAt: null,
        updatedAt: now,
      };

      if (existing) {
        const result = await doctors.updateOne(
          { userId: userObjectId, verificationStatus: "rejected" },
          { $set: applicationFields },
        );
        if (result.matchedCount !== 1) {
          response.status(409).json({ success: false, message: "Application state conflict." });
          return;
        }
        response.status(200).json({
          success: true,
          data: { id: String(existing._id), verificationStatus: "pending" },
        });
        return;
      }

      const insertResult = await doctors.insertOne({
        userId: userObjectId,
        ...applicationFields,
        createdAt: now,
      });

      response.status(201).json({
        success: true,
        data: { id: String(insertResult.insertedId), verificationStatus: "pending" },
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 11000
      ) {
        response.status(409).json({
          success: false,
          message: "Duplicate doctor application or registration number.",
        });
        return;
      }
      next(error);
    }
  },
);

// Approved ডাক্তার কেবল নিজের প্রোফাইলের নির্ধারিত তথ্য হালনাগাদ করতে পারবেন।
router.patch(
  "/me/profile",
  requireAuth,
  requireRole("doctor", "operator"),
  async (request, response, next) => {
    try {
      const parsed = doctorProfileUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid profile update payload." });
        return;
      }

      const authUser = request.authUser;
      if (!authUser || !ObjectId.isValid(authUser.id)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const userObjectId = new ObjectId(authUser.id);
      const { db } = await getMongoConnection();
      await ensureDoctorIndexes(db);

      const doctors = db.collection(DOCTOR_COLLECTION);
      const existing = await doctors.findOne(
        { userId: userObjectId },
        { projection: { verificationStatus: 1 } },
      );

      if (!existing) {
        response.status(404).json({ success: false, message: "Doctor profile not found." });
        return;
      }

      if (existing.verificationStatus !== "approved") {
        response.status(403).json({
          success: false,
          message: "Only approved doctors can update their public profile.",
        });
        return;
      }

      const updated = await doctors.findOneAndUpdate(
        { userId: userObjectId, verificationStatus: "approved" },
        { $set: { ...parsed.data, updatedAt: new Date() } },
        { returnDocument: "after" },
      );

      if (!updated) {
        response.status(409).json({ success: false, message: "Doctor profile update conflict." });
        return;
      }

      const { _id, userId: ownerId, reviewedBy, ...fields } = updated;
      response.json({
        success: true,
        data: {
          id: String(_id),
          userId: String(ownerId),
          reviewedBy: reviewedBy ? String(reviewedBy) : null,
          ...fields,
        },
      });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
