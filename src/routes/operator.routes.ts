import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import {
  changeRequestListQuerySchema,
  createChangeRequestSchema,
  ensureChangeRequestIndexes,
  FACILITY_CHANGE_REQUEST_COLLECTION,
  serializeChangeRequest,
  type FacilityChangeRequestDocument,
} from "../lib/facility-change-requests.js";
import {
  checkFacilityScopedAccess,
  ensureMembershipIndexes,
  FACILITY_MEMBERSHIP_COLLECTION,
  listMembershipsByUser,
  type FacilityMembershipDocument,
} from "../lib/facility-memberships.js";
import {
  ensureFacilityIndexes,
  FACILITY_COLLECTION,
  serializeFacility,
  type FacilityDocument,
} from "../lib/facilities.js";
import {
  buildFacilityAppointmentCountPipeline,
  buildFacilityMonthlyPipeline,
  buildFacilityRevenuePipeline,
  normalizeAggregateCount,
  normalizeVerifiedRevenue,
} from "../lib/analytics.js";
import { APPOINTMENT_COLLECTION, ensureAppointmentIndexes } from "../lib/appointments.js";
import { ensurePaymentIndexes, PAYMENT_COLLECTION, PAYMENT_CURRENCY } from "../lib/payments.js";

/** Operator appointment list query — pagination, status, date ও search filter। */
const operatorAppointmentQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(["pending", "confirmed", "in_progress", "completed", "cancelled"]).optional(),
    localDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    search: z.string().trim().max(100).optional(),
  })
  .refine((data) => !data.from || !data.to || data.from <= data.to, {
    message: "from date cannot be after to date.",
    path: ["from"],
  });

/**
 * Operator-visible appointment projection — শুধু operational field।
 * Clinical notes, prescriptions, tokens বা unrelated patient data কখনোই নয়।
 */
const operatorAppointmentProjection = {
  bookingReference: 1,
  patientId: 1,
  doctorId: 1,
  doctorUserId: 1,
  slotId: 1,
  facilityId: 1,
  localDate: 1,
  start: 1,
  end: 1,
  startAt: 1,
  endAt: 1,
  doctorName: 1,
  clinic: 1,
  fee: 1,
  mode: 1,
  status: 1,
  attendance: 1,
  reason: 1,
  holdExpiresAt: 1,
  cancelledAt: 1,
  cancellationReason: 1,
  rescheduleCount: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

function serializeOperatorAppointment(
  doc: Record<string, unknown>,
  paymentStatus: string | null,
) {
  return {
    id: String(doc._id),
    bookingReference: doc.bookingReference,
    patientId: String(doc.patientId),
    doctorId: String(doc.doctorId),
    doctorUserId: String(doc.doctorUserId),
    slotId: doc.slotId,
    facilityId: doc.facilityId ? String(doc.facilityId) : null,
    localDate: doc.localDate,
    start: doc.start,
    end: doc.end,
    startAt: doc.startAt,
    endAt: doc.endAt,
    doctorName: doc.doctorName,
    clinic: doc.clinic,
    fee: doc.fee,
    mode: doc.mode,
    status: doc.status,
    attendance: doc.attendance ?? null,
    reason: doc.reason ?? null,
    holdExpiresAt: doc.holdExpiresAt ?? null,
    cancelledAt: doc.cancelledAt ?? null,
    cancellationReason: doc.cancellationReason ?? null,
    rescheduleCount: doc.rescheduleCount ?? 0,
    paymentStatus,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Appointment-গুলোর verified payment status map (শুধু paymentStatus)। */
async function loadPaymentStatusMap(
  db: Awaited<ReturnType<typeof getMongoConnection>>["db"],
  appointmentIds: ObjectId[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (appointmentIds.length === 0) return map;
  const payments = await db
    .collection(PAYMENT_COLLECTION)
    .find({ appointmentId: { $in: appointmentIds } })
    .project({ appointmentId: 1, paymentStatus: 1 })
    .toArray();
  for (const payment of payments) {
    const key = String(payment.appointmentId);
    const status = typeof payment.paymentStatus === "string" ? payment.paymentStatus : null;
    if (!status) continue;
    // paid থাকলে সেটাই authoritative; নাহলে সর্বশেষ record।
    if (!map.has(key) || status === "paid") map.set(key, status);
  }
  return map;
}
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

export interface OperatorRouteDeps {
  getMongoConnection: typeof getMongoConnection;
}

/**
 * Operator route factory — DB connection inject করা যায়, যাতে authenticated
 * route-level integration test controlled dependency দিয়ে চলে।
 * Auth middleware mounting layer-এ প্রয়োগ হয় (production router নিচে)।
 */
export function createOperatorRouter(deps: OperatorRouteDeps): Router {
const router = Router();
const getMongoConnection = deps.getMongoConnection;

// ───────────────────────────────────────────────
// GET /api/operator/facilities
// নিজের active facility list — শুধু active membership-এর facility।
// ───────────────────────────────────────────────
router.get("/facilities", async (request, response, next) => {
  try {
    const userId = new ObjectId(request.authUser!.id);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureMembershipIndexes(db),
      ensureFacilityIndexes(db),
    ]);

    // নিজের active operator membership গুলো নাও।
    const memberships = await listMembershipsByUser(db, userId, {
      status: "active",
    });
    const operatorMemberships = memberships.filter(
      (m) => m.membershipType === "operator",
    );

    if (operatorMemberships.length === 0) {
      response
        .set("Cache-Control", "private, no-store")
        .json({ success: true, data: [] });
      return;
    }

    // Membership-এর facilityId দিয়ে active facility গুলো আনো।
    const facilityIds = operatorMemberships.map((m) => m.facilityId);
    const facilities = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .find({ _id: { $in: facilityIds }, status: "active" })
      .sort({ name: 1, _id: 1 })
      .toArray();

    response
      .set("Cache-Control", "private, no-store")
      .json({ success: true, data: facilities.map(serializeFacility) });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// GET /api/operator/facilities/:facilityId
// নিজের assigned facility detail — active membership যাচাই।
// ───────────────────────────────────────────────
router.get("/facilities/:facilityId", async (request, response, next) => {
  try {
    const facilityIdParam = request.params.facilityId;
    if (!ObjectId.isValid(facilityIdParam)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const userId = new ObjectId(request.authUser!.id);
    const facilityId = new ObjectId(facilityIdParam);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureMembershipIndexes(db),
      ensureFacilityIndexes(db),
    ]);

    // Facility-scoped access যাচাই — active membership ও active facility।
    const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
    if (!access.allowed) {
      response.status(403).json({ success: false, message: access.reason });
      return;
    }

    const facility = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .findOne({ _id: facilityId });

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

// ───────────────────────────────────────────────
// GET /api/operator/facilities/:facilityId/analytics
// Facility dashboard — নিজের facility-র appointment, monthly volume ও verified revenue।
// ───────────────────────────────────────────────
router.get("/facilities/:facilityId/analytics", async (request, response, next) => {
  try {
    const facilityIdParam = request.params.facilityId;
    if (!ObjectId.isValid(facilityIdParam)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const userId = new ObjectId(request.authUser!.id);
    const facilityId = new ObjectId(facilityIdParam);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureMembershipIndexes(db),
      ensureFacilityIndexes(db),
      ensureAppointmentIndexes(db),
      ensurePaymentIndexes(db),
    ]);

    const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
    if (!access.allowed) {
      response.status(403).json({ success: false, message: access.reason });
      return;
    }

    const [appointmentCounts, monthly, revenueRows] = await Promise.all([
      db
        .collection(APPOINTMENT_COLLECTION)
        .aggregate(buildFacilityAppointmentCountPipeline(facilityId))
        .toArray(),
      db
        .collection(APPOINTMENT_COLLECTION)
        .aggregate(buildFacilityMonthlyPipeline(facilityId))
        .toArray(),
      db
        .collection(PAYMENT_COLLECTION)
        .aggregate(buildFacilityRevenuePipeline(facilityId))
        .toArray(),
    ]);

    const revenue = normalizeVerifiedRevenue(revenueRows);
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
        },
      });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// POST /api/operator/facilities/:facilityId/change-requests
// Profile change request submit — slug, type, departmentIds ছোঁয়া যাবে না।
// ───────────────────────────────────────────────
router.post(
  "/facilities/:facilityId/change-requests",
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      if (!ObjectId.isValid(facilityIdParam)) {
        response.status(400).json({ success: false, message: "Invalid facility ID." });
        return;
      }

      const parsed = createChangeRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid change request payload." });
        return;
      }

      const userId = new ObjectId(request.authUser!.id);
      const facilityId = new ObjectId(facilityIdParam);
      const { db } = await getMongoConnection();
      await Promise.all([
        ensureMembershipIndexes(db),
        ensureFacilityIndexes(db),
        ensureChangeRequestIndexes(db),
      ]);

      // Facility-scoped access যাচাই।
      const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      // Operator-এর active membership ID নাও।
      const membership = await db
        .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
        .findOne({ userId, facilityId, membershipType: "operator", status: "active" });

      if (!membership) {
        response.status(403).json({ success: false, message: "No active operator membership." });
        return;
      }

      // Facility-এর current values snapshot নাও।
      const facility = await db
        .collection<FacilityDocument>(FACILITY_COLLECTION)
        .findOne({ _id: facilityId });

      if (!facility) {
        response.status(404).json({ success: false, message: "Facility not found." });
        return;
      }

      // proposedChanges-এর keys অনুযায়ী originalValues snapshot।
      // অনুপস্থিত field null হিসেবে রাখা হয়, তাই টাইপে string | null অনুমোদিত।
      const proposed = parsed.data as Record<string, unknown>;
      const originalValues: FacilityChangeRequestDocument["originalValues"] = {};
      for (const key of Object.keys(proposed)) {
        const value = (facility as unknown as Record<string, unknown>)[key];
        originalValues[key as keyof typeof originalValues] =
          typeof value === "string" ? value : null;
      }

      const now = new Date();
      const changeRequest: FacilityChangeRequestDocument = {
        _id: new ObjectId(),
        facilityId,
        membershipId: membership._id,
        requestedBy: userId,
        status: "pending",
        proposedChanges: parsed.data,
        originalValues,
        createdAt: now,
        updatedAt: now,
      };

      await db
        .collection<FacilityChangeRequestDocument>(FACILITY_CHANGE_REQUEST_COLLECTION)
        .insertOne(changeRequest);

      response
        .status(201)
        .json({ success: true, data: serializeChangeRequest(changeRequest) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// GET /api/operator/facilities/:facilityId/change-requests
// নিজের change requests status দেখা।
// ───────────────────────────────────────────────
router.get(
  "/facilities/:facilityId/change-requests",
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      if (!ObjectId.isValid(facilityIdParam)) {
        response.status(400).json({ success: false, message: "Invalid facility ID." });
        return;
      }

      const parsed = changeRequestListQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        response.status(400).json({ success: false, message: "Invalid query parameters." });
        return;
      }

      const userId = new ObjectId(request.authUser!.id);
      const facilityId = new ObjectId(facilityIdParam);
      const { db } = await getMongoConnection();
      await Promise.all([
        ensureMembershipIndexes(db),
        ensureChangeRequestIndexes(db),
      ]);

      // Facility-scoped access যাচাই।
      const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const { page, limit, status } = parsed.data;
      const filter: Record<string, unknown> = { requestedBy: userId, facilityId };
      if (status) filter.status = status;

      const [items, total] = await Promise.all([
        db
          .collection<FacilityChangeRequestDocument>(FACILITY_CHANGE_REQUEST_COLLECTION)
          .find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        db
          .collection<FacilityChangeRequestDocument>(FACILITY_CHANGE_REQUEST_COLLECTION)
          .countDocuments(filter),
      ]);

      response
        .set("Cache-Control", "private, no-store")
        .json({
          success: true,
          data: items.map(serializeChangeRequest),
          total,
          page,
          limit,
        });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// GET /api/operator/facilities/:facilityId/appointments
// Facility-scoped read-only appointment list — active operator membership যাচাই।
// ───────────────────────────────────────────────
router.get("/facilities/:facilityId/appointments", async (request, response, next) => {
  try {
    const facilityIdParam = request.params.facilityId;
    if (!ObjectId.isValid(facilityIdParam)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const parsed = operatorAppointmentQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid appointment query." });
      return;
    }

    const userId = new ObjectId(request.authUser!.id);
    const facilityId = new ObjectId(facilityIdParam);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureMembershipIndexes(db),
      ensureFacilityIndexes(db),
      ensureAppointmentIndexes(db),
      ensurePaymentIndexes(db),
    ]);

    // Facility-scoped access যাচাই — অনুমতি না থাকলে 403।
    const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
    if (!access.allowed) {
      response.status(403).json({ success: false, message: access.reason });
      return;
    }

    const { page, limit, status, localDate, from, to, search } = parsed.data;
    const filter: Record<string, unknown> = { facilityId };
    if (status) filter.status = status;
    if (localDate) {
      filter.localDate = localDate;
    } else if (from || to) {
      const range: Record<string, string> = {};
      if (from) range.$gte = from;
      if (to) range.$lte = to;
      filter.localDate = range;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { bookingReference: { $regex: escaped, $options: "i" } },
        { doctorName: { $regex: escaped, $options: "i" } },
        { clinic: { $regex: escaped, $options: "i" } },
      ];
    }

    const appointments = db.collection(APPOINTMENT_COLLECTION);
    const [items, total] = await Promise.all([
      appointments
        .find(filter, { projection: operatorAppointmentProjection })
        .sort({ startAt: 1, _id: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      appointments.countDocuments(filter),
    ]);

    const paymentMap = await loadPaymentStatusMap(
      db,
      items.map((item) => item._id as ObjectId),
    );

    response
      .set("Cache-Control", "private, no-store")
      .json({
        success: true,
        data: items.map((item) =>
          serializeOperatorAppointment(item, paymentMap.get(String(item._id)) ?? null),
        ),
        total,
        page,
        limit,
      });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// GET /api/operator/facilities/:facilityId/appointments/:appointmentId
// Facility-scoped read-only appointment detail — cross-facility IDOR প্রতিরোধ।
// ───────────────────────────────────────────────
router.get(
  "/facilities/:facilityId/appointments/:appointmentId",
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const appointmentIdParam = request.params.appointmentId;
      if (!ObjectId.isValid(facilityIdParam) || !ObjectId.isValid(appointmentIdParam)) {
        response.status(400).json({ success: false, message: "Invalid identifier." });
        return;
      }

      const userId = new ObjectId(request.authUser!.id);
      const facilityId = new ObjectId(facilityIdParam);
      const appointmentId = new ObjectId(appointmentIdParam);
      const { db } = await getMongoConnection();
      await Promise.all([
        ensureMembershipIndexes(db),
        ensureFacilityIndexes(db),
        ensureAppointmentIndexes(db),
        ensurePaymentIndexes(db),
      ]);

      const access = await checkFacilityScopedAccess(db, userId, facilityId, "operator");
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      // Appointment অবশ্যই authorized facility-র হতে হবে — নাহলে 404 (IDOR প্রতিরোধ)।
      const appointment = await db
        .collection(APPOINTMENT_COLLECTION)
        .findOne(
          { _id: appointmentId, facilityId },
          { projection: operatorAppointmentProjection },
        );
      if (!appointment) {
        response.status(404).json({ success: false, message: "Appointment not found." });
        return;
      }

      const paymentMap = await loadPaymentStatusMap(db, [appointmentId]);
      response
        .set("Cache-Control", "private, no-store")
        .json({
          success: true,
          data: serializeOperatorAppointment(
            appointment,
            paymentMap.get(String(appointmentId)) ?? null,
          ),
        });
    } catch (error) {
      next(error);
    }
  },
);

return router;
}

// Production router — আগের মতোই auth ও operator role যাচাই।
const router = Router();
router.use(requireAuth, requireRole("operator"));
router.use(createOperatorRouter({ getMongoConnection }));

export default router;
