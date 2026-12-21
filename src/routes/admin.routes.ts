import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import {
  adminApplicationQuerySchema,
  canToggleBadge,
  canTransitionVerificationStatus,
  DOCTOR_COLLECTION,
  doctorBadgeSchema,
  doctorReviewSchema,
  ensureDoctorIndexes,
  escapeRegex,
} from "../lib/doctor-verification.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
router.use(requireAuth, requireRole("admin"));

export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(100).optional(),
  role: z.enum(["user", "doctor", "operator", "admin"]).optional(),
  status: z.enum(["active", "suspended"]).optional(),
});

export const statusSchema = z.object({ status: z.enum(["active", "suspended"]) }).strict();

export function canChangeStatus(actorId: string, targetId: string, targetRole: unknown, status: "active" | "suspended"): boolean {
  return status !== "suspended" || (actorId !== targetId && targetRole !== "admin");
}

// Better Auth MongoDB adapter session.userId সাধারণত ObjectId হিসেবে রাখে, তাই উভয় ধরনেই revoke করি।
export function buildSessionRevocationFilter(userId: string): { userId: { $in: Array<string | ObjectId> } } {
  return { userId: { $in: ObjectId.isValid(userId) ? [userId, new ObjectId(userId)] : [userId] } };
}

// Suspend হলে atomic ভাবে tokenVersion বাড়াই যাতে reactivate-এর পরও পুরোনো JWT অকার্যকর থাকে।
export function buildStatusUpdateDocument(status: "active" | "suspended", now = new Date()) {
  return status === "suspended"
    ? { $set: { accountStatus: status, updatedAt: now }, $inc: { tokenVersion: 1 } }
    : { $set: { accountStatus: status, updatedAt: now } };
}

const publicFields = { name: 1, email: 1, role: 1, accountStatus: 1, emailVerified: 1, createdAt: 1, updatedAt: 1 };

router.get("/users", async (request, response, next) => {
  try {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) { response.status(400).json({ success: false, message: "Invalid query." }); return; }
    const { page, limit, search, role, status } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (role) filter.role = role;
    if (status === "suspended") filter.accountStatus = "suspended";
    if (status === "active") filter.$or = [{ accountStatus: "active" }, { accountStatus: { $exists: false } }];
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$and = [{ $or: [{ name: { $regex: safeSearch, $options: "i" } }, { email: { $regex: safeSearch, $options: "i" } }] }];
    }
    const { db } = await getMongoConnection();
    const users = db.collection("user");
    const [items, total] = await Promise.all([
      users.find(filter).project(publicFields).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      users.countDocuments(filter),
    ]);
    response.json({ success: true, data: items.map(({ _id, ...user }) => ({ id: String(_id), ...user })), total, page, limit });
  } catch (error) { next(error); }
});

router.get("/users/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) { response.status(400).json({ success: false, message: "Invalid user ID." }); return; }
    const { db } = await getMongoConnection();
    const user = await db.collection("user").findOne({ _id: new ObjectId(id) }, { projection: publicFields });
    if (!user) { response.status(404).json({ success: false, message: "User not found." }); return; }
    const { _id, ...fields } = user;
    response.json({ success: true, data: { id: String(_id), ...fields } });
  } catch (error) { next(error); }
});

router.patch("/users/:id/status", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = statusSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) { response.status(400).json({ success: false, message: "Invalid status request." }); return; }
    const targetId = new ObjectId(id);
    if (parsed.data.status === "suspended" && id === request.authUser?.id) { response.status(403).json({ success: false, message: "Cannot suspend your own account." }); return; }
    const { client, db } = await getMongoConnection();
    const users = db.collection("user");
    const target = await users.findOne({ _id: targetId }, { projection: { role: 1, accountStatus: 1 } });
    if (!target) { response.status(404).json({ success: false, message: "User not found." }); return; }
    if (!canChangeStatus(request.authUser?.id ?? "", id, target.role, parsed.data.status)) { response.status(403).json({ success: false, message: "Cannot suspend an admin account." }); return; }
    // Status ও session revocation একই transaction-এ রাখি।
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const result = await users.updateOne(
          { _id: targetId, ...(parsed.data.status === "suspended" ? { role: { $ne: "admin" } } : {}) },
          buildStatusUpdateDocument(parsed.data.status),
          { session },
        );
        if (result.matchedCount !== 1) throw new Error("Account status conflict.");
        if (parsed.data.status === "suspended") await db.collection("session").deleteMany(buildSessionRevocationFilter(id), { session });
      });
    } finally { await session.endSession(); }
    response.json({ success: true, status: parsed.data.status });
  } catch (error) { next(error); }
});

router.get("/doctor-applications", async (request, response, next) => {
  try {
    const parsed = adminApplicationQuerySchema.safeParse(request.query);
    if (!parsed.success) { response.status(400).json({ success: false, message: "Invalid query." }); return; }
    const { page, limit, status, search } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.verificationStatus = status;
    if (search) {
      const safeSearch = escapeRegex(search);
      filter.$or = [
        { name: { $regex: safeSearch, $options: "i" } },
        { specialty: { $regex: safeSearch, $options: "i" } },
        { clinic: { $regex: safeSearch, $options: "i" } },
        { city: { $regex: safeSearch, $options: "i" } },
        { registrationNumber: { $regex: safeSearch, $options: "i" } },
      ];
    }
    const { db } = await getMongoConnection();
    await ensureDoctorIndexes(db);
    const doctors = db.collection(DOCTOR_COLLECTION);
    const [items, total] = await Promise.all([
      doctors.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      doctors.countDocuments(filter),
    ]);
    response.json({
      success: true,
      data: items.map(({ _id, userId, reviewedBy, ...fields }) => ({
        id: String(_id),
        userId: String(userId),
        reviewedBy: reviewedBy ? String(reviewedBy) : null,
        ...fields,
      })),
      total,
      page,
      limit,
    });
  } catch (error) { next(error); }
});

router.get("/doctor-applications/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) { response.status(400).json({ success: false, message: "Invalid application ID." }); return; }
    const { db } = await getMongoConnection();
    await ensureDoctorIndexes(db);
    const application = await db.collection(DOCTOR_COLLECTION).findOne({ _id: new ObjectId(id) });
    if (!application) { response.status(404).json({ success: false, message: "Doctor application not found." }); return; }
    const { _id, userId, reviewedBy, ...fields } = application;
    response.json({
      success: true,
      data: { id: String(_id), userId: String(userId), reviewedBy: reviewedBy ? String(reviewedBy) : null, ...fields },
    });
  } catch (error) { next(error); }
});

router.patch("/doctor-applications/:id/review", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = doctorReviewSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid review request." });
      return;
    }

    const adminId = request.authUser?.id;
    if (!adminId || !ObjectId.isValid(adminId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const applicationId = new ObjectId(id);
    const { client, db } = await getMongoConnection();
    await ensureDoctorIndexes(db);
    const doctors = db.collection(DOCTOR_COLLECTION);
    const target = await doctors.findOne(
      { _id: applicationId },
      { projection: { userId: 1, verificationStatus: 1 } },
    );

    if (!target) { response.status(404).json({ success: false, message: "Doctor application not found." }); return; }
    if (!canTransitionVerificationStatus(target.verificationStatus, parsed.data.action)) {
      response.status(409).json({ success: false, message: "Only pending applications can be reviewed." });
      return;
    }

    const now = new Date();
    const nextStatus = parsed.data.action === "approve" ? "approved" : "rejected";
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const appResult = await doctors.updateOne(
          { _id: applicationId, verificationStatus: "pending" },
          {
            $set: {
              verificationStatus: nextStatus,
              verifiedBadge: parsed.data.action === "approve",
              rejectionReason: parsed.data.action === "reject" ? parsed.data.rejectionReason ?? null : null,
              reviewedBy: new ObjectId(adminId),
              reviewedAt: now,
              updatedAt: now,
            },
          },
          { session },
        );
        if (appResult.matchedCount !== 1) throw new Error("Verification status conflict.");

        if (parsed.data.action === "approve" && target.userId instanceof ObjectId) {
          // অনুমোদিত সাধারণ user-কে doctor role দিই; admin বা operator role অক্ষত থাকে।
          await db.collection("user").updateOne(
            { _id: target.userId, role: "user" },
            { $set: { role: "doctor", updatedAt: now } },
            { session },
          );
        }
      });
    } finally {
      await session.endSession();
    }

    response.json({ success: true, verificationStatus: nextStatus, verifiedBadge: parsed.data.action === "approve" });
  } catch (error) { next(error); }
});

router.patch("/doctors/:id/badge", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = doctorBadgeSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid badge request." });
      return;
    }

    const doctorId = new ObjectId(id);
    const { db } = await getMongoConnection();
    await ensureDoctorIndexes(db);
    const doctors = db.collection(DOCTOR_COLLECTION);
    const target = await doctors.findOne({ _id: doctorId }, { projection: { verificationStatus: 1 } });
    if (!target) { response.status(404).json({ success: false, message: "Doctor profile not found." }); return; }
    if (!canToggleBadge(target.verificationStatus)) {
      response.status(409).json({ success: false, message: "Only approved doctors can have a verified badge." });
      return;
    }

    await doctors.updateOne(
      { _id: doctorId, verificationStatus: "approved" },
      { $set: { verifiedBadge: parsed.data.verifiedBadge, updatedAt: new Date() } },
    );

    response.json({ success: true, verifiedBadge: parsed.data.verifiedBadge });
  } catch (error) { next(error); }
});

export default router;
