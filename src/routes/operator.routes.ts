import { Router } from "express";
import { ObjectId } from "mongodb";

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

return router;
}

// Production router — আগের মতোই auth ও operator role যাচাই।
const router = Router();
router.use(requireAuth, requireRole("operator"));
router.use(createOperatorRouter({ getMongoConnection }));

export default router;
