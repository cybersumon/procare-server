import { Router, type RequestHandler } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import {
  createFacilitySchema,
  ensureFacilityIndexes,
  FACILITY_COLLECTION,
  facilityListQuerySchema,
  facilityStatusSchema,
  generateSlug,
  serializeFacility,
  updateFacilitySchema,
  validateDepartmentIds,
  type FacilityDocument,
} from "../lib/facilities.js";
import {
  buildAdminActiveAppointmentPipeline,
  buildAdminTopSpecialtiesPipeline,
  buildVerifiedRevenuePipeline,
  normalizeAggregateCount,
  normalizeVerifiedRevenue,
} from "../lib/analytics.js";
import {
  APPOINTMENT_COLLECTION,
  appointmentListQuerySchema,
  ensureAppointmentIndexes,
  serializeAdminAppointment,
} from "../lib/appointments.js";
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
import {
  createDepartmentSchema,
  DEPARTMENT_COLLECTION,
  departmentListQuerySchema,
  ensureDepartmentIndexes,
  serializeDepartment,
  type DepartmentDocument,
  updateDepartmentSchema,
} from "../lib/departments.js";
import {
  ensurePaymentIndexes,
  paymentListQuerySchema,
  PAYMENT_COLLECTION,
  serializeAdminTransaction,
} from "../lib/payments.js";
import {
  ensureSupportTicketIndexes,
  serializeAdminSupportTicket,
  SUPPORT_TICKET_COLLECTION,
  supportTicketListQuerySchema,
  supportTicketStatusSchema,
  type SupportTicketDocument,
} from "../lib/support-tickets.js";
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

router.use("/tickets", privateNoStore);
router.use(requireAuth, requireRole("admin"));

export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(100).optional(),
  role: z.enum(["user", "doctor", "operator", "admin"]).optional(),
  status: z.enum(["active", "suspended"]).optional(),
});

export const statusSchema = z.object({ status: z.enum(["active", "suspended"]) }).strict();
export const adminTransactionQuerySchema = paymentListQuerySchema.extend({
  status: z.enum(["initiated", "paid", "failed", "cancelled", "expired", "review"]).optional(),
});

export function canChangeStatus(actorId: string, targetId: string, targetRole: unknown, status: "active" | "suspended"): boolean {
  return status !== "suspended" || (actorId !== targetId && targetRole !== "admin");
}

router.get("/tickets", async (request, response, next) => {
  try {
    const parsed = supportTicketListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid support ticket query." });
      return;
    }

    const { page, limit, status } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;

    const { db } = await getMongoConnection();
    await ensureSupportTicketIndexes(db);
    const tickets = db.collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION);
    const [items, total] = await Promise.all([
      tickets
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      tickets.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map((ticket) => serializeAdminSupportTicket(ticket)),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/tickets/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = supportTicketStatusSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid support ticket update." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureSupportTicketIndexes(db);
    const ticket = await db.collection<SupportTicketDocument>(SUPPORT_TICKET_COLLECTION).findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: { status: parsed.data.status, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!ticket) {
      response.status(404).json({ success: false, message: "Support ticket not found." });
      return;
    }

    response.json({ success: true, data: serializeAdminSupportTicket(ticket) });
  } catch (error) {
    next(error);
  }
});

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

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

router.get("/analytics", async (_request, response, next) => {
  try {
    const now = new Date();
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureAppointmentIndexes(db),
      ensureDoctorIndexes(db),
      ensurePaymentIndexes(db),
    ]);

    const [revenueRows, userCountRows, activeAppointmentRows, topSpecialties] = await Promise.all([
      db.collection(PAYMENT_COLLECTION).aggregate(buildVerifiedRevenuePipeline()).toArray(),
      db.collection("user").aggregate([{ $count: "total" }]).toArray(),
      db.collection(APPOINTMENT_COLLECTION).aggregate(buildAdminActiveAppointmentPipeline(now)).toArray(),
      db.collection(APPOINTMENT_COLLECTION).aggregate(buildAdminTopSpecialtiesPipeline(now)).toArray(),
    ]);
    const revenue = normalizeVerifiedRevenue(revenueRows);

    response
      .set("Cache-Control", "private, no-store")
      .json({
        success: true,
        data: {
          revenue: revenue.revenue,
          currency: "BDT",
          paidAppointmentCount: revenue.paidAppointmentCount,
          totalUsers: normalizeAggregateCount(userCountRows),
          activeAppointments: normalizeAggregateCount(activeAppointmentRows),
          topSpecialties,
        },
      });
  } catch (error) {
    next(error);
  }
});

router.get("/appointments", async (request, response, next) => {
  try {
    const parsed = appointmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid appointment query." });
      return;
    }

    const { page, limit, status } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;

    const { db } = await getMongoConnection();
    await ensureAppointmentIndexes(db);
    const appointments = db.collection(APPOINTMENT_COLLECTION);
    const [items, total] = await Promise.all([
      appointments
        .find(filter)
        .sort({ startAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      appointments.countDocuments(filter),
    ]);

    response
      .set("Cache-Control", "private, no-store")
      .json({
        success: true,
        data: items.map((item) => serializeAdminAppointment(item)),
        total,
        page,
        limit,
      });
  } catch (error) {
    next(error);
  }
});

router.get("/transactions", async (request, response, next) => {
  try {
    const parsed = adminTransactionQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid transaction query." });
      return;
    }

    const { page, limit, status } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (status) filter.paymentStatus = status;

    const { db } = await getMongoConnection();
    await ensurePaymentIndexes(db);
    const payments = db.collection(PAYMENT_COLLECTION);
    const [items, total] = await Promise.all([
      payments
        .find(filter)
        .sort({ _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      payments.countDocuments(filter),
    ]);

    response
      .set("Cache-Control", "private, no-store")
      .json({
        success: true,
        data: items.map((item) => serializeAdminTransaction(item)),
        total,
        page,
        limit,
      });
  } catch (error) {
    next(error);
  }
});

router.get("/departments", async (request, response, next) => {
  try {
    const parsed = departmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid department query." });
      return;
    }

    const { page, limit, active } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (active !== undefined) filter.active = active;

    const { db } = await getMongoConnection();
    await ensureDepartmentIndexes(db);
    const departments = db.collection<DepartmentDocument>(DEPARTMENT_COLLECTION);
    const [items, total] = await Promise.all([
      departments
        .find(filter)
        .sort({ specialty: 1, _id: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      departments.countDocuments(filter),
    ]);

    response
      .set("Cache-Control", "private, no-store")
      .json({ success: true, data: items.map(serializeDepartment), total, page, limit });
  } catch (error) {
    next(error);
  }
});

router.post("/departments", async (request, response, next) => {
  try {
    const parsed = createDepartmentSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid department payload." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureDepartmentIndexes(db);
    const now = new Date();
    const department = {
      _id: new ObjectId(),
      ...parsed.data,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection<DepartmentDocument>(DEPARTMENT_COLLECTION).insertOne(department);
    response.status(201).json({
      success: true,
      data: serializeDepartment(department),
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      response.status(409).json({ success: false, message: "A department with this specialty already exists." });
      return;
    }
    next(error);
  }
});

router.patch("/departments/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = updateDepartmentSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid department update." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureDepartmentIndexes(db);
    const updated = await db.collection<DepartmentDocument>(DEPARTMENT_COLLECTION).findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: { ...parsed.data, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) {
      response.status(404).json({ success: false, message: "Department not found." });
      return;
    }

    response.json({ success: true, data: serializeDepartment(updated) });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      response.status(409).json({ success: false, message: "A department with this specialty already exists." });
      return;
    }
    next(error);
  }
});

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

// ─────────────────────────────────────────────────────────────
// Facility Management Endpoints
// ─────────────────────────────────────────────────────────────

// Paginated facility list — name search, type/city/status filter, deterministic sort।
router.get("/facilities", async (request, response, next) => {
  try {
    const parsed = facilityListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid facility query." });
      return;
    }

    const { page, limit, search, type, city, status } = parsed.data;
    const filter: Record<string, unknown> = {};
    if (type) filter.type = type;
    if (city) filter.city = { $regex: `^${escapeRegex(city)}$`, $options: "i" };
    if (status) filter.status = status;
    if (search) {
      // Name search — regex escape করে injection থেকে রক্ষা করি।
      filter.name = { $regex: escapeRegex(search), $options: "i" };
    }

    const { db } = await getMongoConnection();
    await ensureFacilityIndexes(db);
    const facilities = db.collection<FacilityDocument>(FACILITY_COLLECTION);
    const [items, total] = await Promise.all([
      facilities
        .find(filter)
        .sort({ name: 1, _id: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      facilities.countDocuments(filter),
    ]);

    response
      .set("Cache-Control", "private, no-store")
      .json({ success: true, data: items.map(serializeFacility), total, page, limit });
  } catch (error) {
    next(error);
  }
});

// Single facility by ID।
router.get("/facilities/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureFacilityIndexes(db);
    const facility = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .findOne({ _id: new ObjectId(id) });
    if (!facility) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    response
      .set("Cache-Control", "private, no-store")
      .json({ success: true, data: serializeFacility(facility) });
  } catch (error) {
    next(error);
  }
});

// Facility তৈরি — slug server-side generate, department IDs DB-এ validate।
router.post("/facilities", async (request, response, next) => {
  try {
    const parsed = createFacilitySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid facility payload." });
      return;
    }

    const adminId = request.authUser?.id;
    if (!adminId || !ObjectId.isValid(adminId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureFacilityIndexes(db);

    // Department IDs যাচাই — inactive বা অস্তিত্বহীন ID প্রত্যাখ্যান।
    const { valid: validDeptIds, invalid: invalidDeptIds } = await validateDepartmentIds(
      db,
      parsed.data.departmentIds,
    );
    if (invalidDeptIds.length > 0) {
      response.status(400).json({
        success: false,
        message: `Invalid or inactive department IDs: ${invalidDeptIds.join(", ")}.`,
      });
      return;
    }

    const now = new Date();
    const adminObjectId = new ObjectId(adminId);
    const facilityId = new ObjectId();
    // Name থেকে ASCII slug তৈরি; Bangla বা non-ASCII-only name ফাঁকা slug দিলে
    // facilityId-এর পুরো ২৪-char hex fallback ব্যবহার করি — ObjectId globally unique।
    const nameSlug = generateSlug(parsed.data.name);
    const slug = nameSlug !== "" ? nameSlug : facilityId.toHexString();
    const facility: FacilityDocument = {
      _id: facilityId,
      name: parsed.data.name,
      slug,
      type: parsed.data.type,
      ...(parsed.data.description !== undefined && { description: parsed.data.description }),
      address: parsed.data.address,
      city: parsed.data.city,
      ...(parsed.data.phone !== undefined && { phone: parsed.data.phone }),
      ...(parsed.data.email !== undefined && { email: parsed.data.email }),
      ...(parsed.data.website !== undefined && { website: parsed.data.website }),
      ...(parsed.data.logoUrl !== undefined && { logoUrl: parsed.data.logoUrl }),
      departmentIds: validDeptIds,
      status: "active",
      createdBy: adminObjectId,
      updatedBy: adminObjectId,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection<FacilityDocument>(FACILITY_COLLECTION).insertOne(facility);
    response
      .status(201)
      .json({ success: true, data: serializeFacility(facility) });
  } catch (error) {
    // Slug unique index violation — concurrent duplicate creation নিরাপদে ধরি।
    if (isDuplicateKeyError(error)) {
      response.status(409).json({ success: false, message: "A facility with this slug already exists. Use a distinct name." });
      return;
    }
    next(error);
  }
});

// Partial profile update — name/type/slug অপরিবর্তিত থাকে।
router.patch("/facilities/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = updateFacilitySchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid facility update." });
      return;
    }

    const adminId = request.authUser?.id;
    if (!adminId || !ObjectId.isValid(adminId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureFacilityIndexes(db);

    // Department IDs থাকলে যাচাই করি।
    let resolvedDeptIds: ObjectId[] | undefined;
    if (parsed.data.departmentIds !== undefined) {
      const { valid, invalid } = await validateDepartmentIds(db, parsed.data.departmentIds);
      if (invalid.length > 0) {
        response.status(400).json({
          success: false,
          message: `Invalid or inactive department IDs: ${invalid.join(", ")}.`,
        });
        return;
      }
      resolvedDeptIds = valid;
    }

    // Update payload তৈরি — undefined field $set-এ রাখি না।
    const setFields: Record<string, unknown> = { updatedBy: new ObjectId(adminId), updatedAt: new Date() };
    for (const [key, value] of Object.entries(parsed.data)) {
      if (key !== "departmentIds" && value !== undefined) setFields[key] = value;
    }
    if (resolvedDeptIds !== undefined) setFields.departmentIds = resolvedDeptIds;

    const updated = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: setFields },
        { returnDocument: "after" },
      );
    if (!updated) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    response.json({ success: true, data: serializeFacility(updated) });
  } catch (error) {
    // PATCH-এ slug পরিবর্তন হয় না, তবে defensive হিসেবে duplicate key ধরি।
    if (isDuplicateKeyError(error)) {
      response.status(409).json({ success: false, message: "A facility with this slug already exists. Use a distinct name." });
      return;
    }
    next(error);
  }
});

// Facility activate বা suspend।
router.patch("/facilities/:id/status", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = facilityStatusSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid facility status request." });
      return;
    }

    const adminId = request.authUser?.id;
    if (!adminId || !ObjectId.isValid(adminId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureFacilityIndexes(db);
    const updated = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: { status: parsed.data.status, updatedBy: new ObjectId(adminId), updatedAt: new Date() } },
        { returnDocument: "after" },
      );
    if (!updated) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    response.json({ success: true, status: updated.status });
  } catch (error) {
    next(error);
  }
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
