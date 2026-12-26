import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  canTransitionDiagnosticBooking,
  computeDiagnosticBookingPrice,
  DIAGNOSTIC_BOOKING_COLLECTION,
  DIAGNOSTIC_CATEGORIES,
  DIAGNOSTIC_CATEGORY_LABELS,
  DIAGNOSTIC_SERVICE_COLLECTION,
  diagnosticBookingCancelSchema,
  diagnosticBookingCreateSchema,
  diagnosticBookingStatusSchema,
  diagnosticServiceListQuerySchema,
  diagnosticServiceSchema,
  diagnosticServiceUpdateSchema,
  ensureDiagnosticIndexes,
  generateDiagnosticReference,
  isHomeCollectionEligible,
  serializeDiagnosticBooking,
  serializeDiagnosticService,
  type DiagnosticBookingDocument,
  type DiagnosticServiceDocument,
} from "../lib/diagnostic-services.js";
import { FACILITY_COLLECTION } from "../lib/facilities.js";
import { checkFacilityScopedAccess } from "../lib/facility-memberships.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
router.use((_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
});

/** Public: category তালিকা (label সহ) — discovery filter-এর জন্য। */
router.get("/categories", (_request, response) => {
  response.json({
    success: true,
    data: DIAGNOSTIC_CATEGORIES.map((key) => ({
      key,
      label: DIAGNOSTIC_CATEGORY_LABELS[key],
    })),
  });
});

/**
 * Public: diagnostic service discovery।
 * কেবল active service + active facility দেখাই — অনুমান নয়।
 */
router.get("/services", async (request, response, next) => {
  try {
    const parsed = diagnosticServiceListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid diagnostic query." });
      return;
    }
    const { page, limit, category, facilityId, search, homeCollection, sort } = parsed.data;
    const { db } = await getMongoConnection();
    await ensureDiagnosticIndexes(db);

    const match: Record<string, unknown> = { isActive: true };
    if (category) match.category = category;
    if (facilityId) match.facilityId = new ObjectId(facilityId);
    if (homeCollection === "true") match.homeCollectionAvailable = true;
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      match.$or = [
        { name: { $regex: safe, $options: "i" } },
        { description: { $regex: safe, $options: "i" } },
      ];
    }

    const sortSpec: Record<string, 1 | -1> =
      sort === "price_asc"
        ? { price: 1, _id: -1 }
        : sort === "price_desc"
          ? { price: -1, _id: -1 }
          : sort === "name_asc"
            ? { name: 1, _id: -1 }
            : { _id: -1 };

    const collection = db.collection<DiagnosticServiceDocument>(DIAGNOSTIC_SERVICE_COLLECTION);
    const [items, total] = await Promise.all([
      collection
        .find(match)
        .sort(sortSpec)
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      collection.countDocuments(match),
    ]);

    // Facility তথ্য যোগ করি (active facility-ই)।
    const facilityIds = Array.from(new Set(items.map((item) => String(item.facilityId))));
    const facilities = await db
      .collection(FACILITY_COLLECTION)
      .find({ _id: { $in: facilityIds.map((id) => new ObjectId(id)) }, status: "active" })
      .project({ name: 1, address: 1, city: 1, type: 1 })
      .toArray();
    const facilityMap = new Map(facilities.map((f) => [String(f._id), f]));

    const data = items
      .filter((item) => facilityMap.has(String(item.facilityId)))
      .map((item) => {
        const facility = facilityMap.get(String(item.facilityId));
        return {
          ...serializeDiagnosticService(item),
          facilityName: facility?.name ?? "",
          facilityAddress: facility?.address ?? "",
          facilityCity: facility?.city ?? "",
        };
      });

    response.json({ success: true, data, total, page, limit });
  } catch (error) {
    next(error);
  }
});

/** Public: একটি service-এর বিস্তারিত। */
router.get("/services/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid service ID." });
      return;
    }
    const { db } = await getMongoConnection();
    await ensureDiagnosticIndexes(db);
    const service = await db
      .collection<DiagnosticServiceDocument>(DIAGNOSTIC_SERVICE_COLLECTION)
      .findOne({ _id: new ObjectId(id), isActive: true });
    if (!service) {
      response.status(404).json({ success: false, message: "Diagnostic service not found." });
      return;
    }
    const facility = await db
      .collection(FACILITY_COLLECTION)
      .findOne({ _id: service.facilityId, status: "active" });
    if (!facility) {
      response.status(404).json({ success: false, message: "Facility is not available." });
      return;
    }
    response.json({
      success: true,
      data: {
        ...serializeDiagnosticService(service),
        facilityName: facility.name,
        facilityAddress: facility.address,
        facilityCity: facility.city,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Operator: facility-scoped service management
// ───────────────────────────────────────────────

/** Operator নিজের facility-র service তালিকা দেখেন। */
router.get(
  "/operator/facilities/:facilityId/services",
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const userIdStr = request.authUser?.id;
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        !userIdStr ||
        !ObjectId.isValid(userIdStr)
      ) {
        response.status(400).json({ success: false, message: "Invalid facility request." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userIdStr),
        new ObjectId(facilityIdParam),
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const items = await db
        .collection<DiagnosticServiceDocument>(DIAGNOSTIC_SERVICE_COLLECTION)
        .find({ facilityId: new ObjectId(facilityIdParam) })
        .sort({ _id: -1 })
        .limit(200)
        .toArray();

      response.json({
        success: true,
        data: items.map((item) => serializeDiagnosticService(item)),
      });
    } catch (error) {
      next(error);
    }
  },
);

/** Operator নতুন diagnostic service যোগ করেন। */
router.post(
  "/operator/facilities/:facilityId/services",
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const userIdStr = request.authUser?.id;
      const parsed = diagnosticServiceSchema.safeParse(request.body);
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        !userIdStr ||
        !ObjectId.isValid(userIdStr) ||
        !parsed.success
      ) {
        response.status(400).json({ success: false, message: "Invalid diagnostic service payload." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userIdStr),
        new ObjectId(facilityIdParam),
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const now = new Date();
      const doc: DiagnosticServiceDocument = {
        _id: new ObjectId(),
        facilityId: new ObjectId(facilityIdParam),
        name: parsed.data.name,
        category: parsed.data.category,
        description: parsed.data.description,
        price: parsed.data.price,
        preparationInstructions: parsed.data.preparationInstructions,
        turnaroundHours: parsed.data.turnaroundHours,
        homeCollectionAvailable: parsed.data.homeCollectionAvailable,
        homeCollectionCharge: parsed.data.homeCollectionCharge,
        isActive: parsed.data.isActive,
        createdBy: new ObjectId(userIdStr),
        updatedBy: new ObjectId(userIdStr),
        createdAt: now,
        updatedAt: now,
      };
      await db.collection(DIAGNOSTIC_SERVICE_COLLECTION).insertOne(doc);

      response.status(201).json({ success: true, data: serializeDiagnosticService(doc) });
    } catch (error) {
      next(error);
    }
  },
);

/** Operator service আপডেট করেন — শুধু নিজের facility-র। */
router.patch(
  "/operator/facilities/:facilityId/services/:serviceId",
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const serviceIdParam = request.params.serviceId;
      const userIdStr = request.authUser?.id;
      const parsed = diagnosticServiceUpdateSchema.safeParse(request.body);
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        typeof serviceIdParam !== "string" ||
        !ObjectId.isValid(serviceIdParam) ||
        !userIdStr ||
        !ObjectId.isValid(userIdStr) ||
        !parsed.success
      ) {
        response.status(400).json({ success: false, message: "Invalid diagnostic service update." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userIdStr),
        new ObjectId(facilityIdParam),
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const collection = db.collection<DiagnosticServiceDocument>(DIAGNOSTIC_SERVICE_COLLECTION);
      // Facility scope — অন্য facility-র service কখনো আপডেট হয় না।
      const existing = await collection.findOne({
        _id: new ObjectId(serviceIdParam),
        facilityId: new ObjectId(facilityIdParam),
      });
      if (!existing) {
        response.status(404).json({ success: false, message: "Diagnostic service not found." });
        return;
      }

      const update: Record<string, unknown> = {
        updatedBy: new ObjectId(userIdStr),
        updatedAt: new Date(),
      };
      for (const [key, value] of Object.entries(parsed.data)) {
        if (value !== undefined) update[key] = value;
      }

      const updated = await collection.findOneAndUpdate(
        { _id: existing._id, facilityId: new ObjectId(facilityIdParam) },
        { $set: update },
        { returnDocument: "after" },
      );
      response.json({ success: true, data: serializeDiagnosticService(updated ?? existing) });
    } catch (error) {
      next(error);
    }
  },
);

/** Operator facility-র diagnostic booking তালিকা দেখেন। */
router.get(
  "/operator/facilities/:facilityId/bookings",
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const userIdStr = request.authUser?.id;
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        !userIdStr ||
        !ObjectId.isValid(userIdStr)
      ) {
        response.status(400).json({ success: false, message: "Invalid facility request." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userIdStr),
        new ObjectId(facilityIdParam),
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const items = await db
        .collection<DiagnosticBookingDocument>(DIAGNOSTIC_BOOKING_COLLECTION)
        .find({ facilityId: new ObjectId(facilityIdParam) })
        .sort({ createdAt: -1 })
        .limit(200)
        .toArray();

      response.json({
        success: true,
        data: items.map((item) => serializeDiagnosticBooking(item)),
      });
    } catch (error) {
      next(error);
    }
  },
);

/** Operator booking status আপডেট করেন — explicit transition যাচাই। */
router.patch(
  "/operator/facilities/:facilityId/bookings/:bookingId/status",
  requireAuth,
  requireRole("operator"),
  async (request, response, next) => {
    try {
      const facilityIdParam = request.params.facilityId;
      const bookingIdParam = request.params.bookingId;
      const userIdStr = request.authUser?.id;
      const parsed = diagnosticBookingStatusSchema.safeParse(request.body);
      if (
        typeof facilityIdParam !== "string" ||
        !ObjectId.isValid(facilityIdParam) ||
        typeof bookingIdParam !== "string" ||
        !ObjectId.isValid(bookingIdParam) ||
        !userIdStr ||
        !ObjectId.isValid(userIdStr) ||
        !parsed.success
      ) {
        response.status(400).json({ success: false, message: "Invalid booking status request." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const access = await checkFacilityScopedAccess(
        db,
        new ObjectId(userIdStr),
        new ObjectId(facilityIdParam),
        "operator",
      );
      if (!access.allowed) {
        response.status(403).json({ success: false, message: access.reason });
        return;
      }

      const collection = db.collection<DiagnosticBookingDocument>(DIAGNOSTIC_BOOKING_COLLECTION);
      const existing = await collection.findOne({
        _id: new ObjectId(bookingIdParam),
        facilityId: new ObjectId(facilityIdParam),
      });
      if (!existing) {
        response.status(404).json({ success: false, message: "Diagnostic booking not found." });
        return;
      }
      if (!canTransitionDiagnosticBooking(existing.status, parsed.data.status)) {
        response.status(409).json({
          success: false,
          message: `Cannot move booking from ${existing.status} to ${parsed.data.status}.`,
        });
        return;
      }

      const now = new Date();
      const statusUpdate: Record<string, unknown> = {
        $set: { status: parsed.data.status, updatedAt: now },
        $push: {
          statusHistory: {
            status: parsed.data.status,
            at: now,
            ...(parsed.data.note ? { note: parsed.data.note } : {}),
          },
        },
      };
      const updated = await collection.findOneAndUpdate(
        { _id: existing._id, facilityId: new ObjectId(facilityIdParam), status: existing.status },
        statusUpdate,
        { returnDocument: "after" },
      );
      if (!updated) {
        response.status(409).json({ success: false, message: "Booking status changed. Please refresh." });
        return;
      }
      response.json({ success: true, data: serializeDiagnosticBooking(updated) });
    } catch (error) {
      next(error);
    }
  },
);

// ───────────────────────────────────────────────
// Patient: diagnostic booking
// ───────────────────────────────────────────────

/** Patient একটি diagnostic service বুক করেন। Price server-controlled। */
router.post(
  "/bookings",
  requireAuth,
  requireRole("user"),
  async (request, response, next) => {
    try {
      const parsed = diagnosticBookingCreateSchema.safeParse(request.body);
      const patientIdStr = request.authUser?.id;
      if (!parsed.success || !patientIdStr || !ObjectId.isValid(patientIdStr)) {
        response.status(400).json({ success: false, message: "Invalid diagnostic booking request." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);

      const service = await db
        .collection<DiagnosticServiceDocument>(DIAGNOSTIC_SERVICE_COLLECTION)
        .findOne({ _id: new ObjectId(parsed.data.serviceId), isActive: true });
      if (!service) {
        response.status(404).json({ success: false, message: "Diagnostic service not found." });
        return;
      }
      const facility = await db
        .collection(FACILITY_COLLECTION)
        .findOne({ _id: service.facilityId, status: "active" });
      if (!facility) {
        response.status(409).json({ success: false, message: "Facility is not currently active." });
        return;
      }

      // Home collection eligibility — service ও mode দুটোই মিলতে হবে।
      if (!isHomeCollectionEligible(service, parsed.data.collectionMode)) {
        response.status(409).json({
          success: false,
          message: "Home collection is not available for this service.",
        });
        return;
      }

      // Authoritative price — client কখনো দাম দেয় না।
      const pricing = computeDiagnosticBookingPrice(service, parsed.data.collectionMode);
      if (!pricing) {
        response.status(409).json({ success: false, message: "Service pricing is unavailable." });
        return;
      }

      const patientId = new ObjectId(patientIdStr);
      const collection = db.collection<DiagnosticBookingDocument>(DIAGNOSTIC_BOOKING_COLLECTION);
      const now = new Date();

      // Duplicate booking protection — একই slot-এ active booking থাকলে 409।
      const duplicate = await collection.findOne({
        patientId,
        serviceId: service._id,
        localDate: parsed.data.localDate,
        start: parsed.data.start,
        status: { $in: ["requested", "confirmed", "collection_scheduled"] },
      });
      if (duplicate) {
        response.status(409).json({
          success: false,
          message: "You already have an active booking for this service at this time.",
        });
        return;
      }

      const doc: DiagnosticBookingDocument = {
        _id: new ObjectId(),
        reference: generateDiagnosticReference(),
        serviceId: service._id,
        facilityId: service.facilityId,
        patientId,
        serviceName: service.name,
        category: service.category,
        facilityName: facility.name,
        facilityAddress: facility.address,
        facilityCity: facility.city,
        price: pricing.price,
        collectionMode: parsed.data.collectionMode,
        collectionCharge: pricing.collectionCharge,
        collectionAddress: parsed.data.collectionAddress,
        localDate: parsed.data.localDate,
        start: parsed.data.start,
        notes: parsed.data.notes,
        status: "requested",
        statusHistory: [{ status: "requested", at: now }],
        createdAt: now,
        updatedAt: now,
      };

      try {
        await collection.insertOne(doc);
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
          response.status(409).json({
            success: false,
            message: "You already have an active booking for this service at this time.",
          });
          return;
        }
        throw error;
      }

      response.status(201).json({
        success: true,
        data: { ...serializeDiagnosticBooking(doc), total: pricing.total },
      });
    } catch (error) {
      next(error);
    }
  },
);

/** Patient নিজের diagnostic booking তালিকা দেখেন। */
router.get("/bookings/me", requireAuth, requireRole("user"), async (request, response, next) => {
  try {
    const patientIdStr = request.authUser?.id;
    if (!patientIdStr || !ObjectId.isValid(patientIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    await ensureDiagnosticIndexes(db);
    const items = await db
      .collection<DiagnosticBookingDocument>(DIAGNOSTIC_BOOKING_COLLECTION)
      .find({ patientId: new ObjectId(patientIdStr) })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    response.json({
      success: true,
      data: items.map((item) => serializeDiagnosticBooking(item)),
    });
  } catch (error) {
    next(error);
  }
});

/** Patient নিজের booking বাতিল করেন — শুধু requested/confirmed অবস্থায়। */
router.patch(
  "/bookings/:id/cancel",
  requireAuth,
  requireRole("user"),
  async (request, response, next) => {
    try {
      const id = request.params.id;
      const parsed = diagnosticBookingCancelSchema.safeParse(request.body ?? {});
      const patientIdStr = request.authUser?.id;
      if (
        typeof id !== "string" ||
        !ObjectId.isValid(id) ||
        !parsed.success ||
        !patientIdStr ||
        !ObjectId.isValid(patientIdStr)
      ) {
        response.status(400).json({ success: false, message: "Invalid cancellation request." });
        return;
      }
      const { db } = await getMongoConnection();
      await ensureDiagnosticIndexes(db);
      const collection = db.collection<DiagnosticBookingDocument>(DIAGNOSTIC_BOOKING_COLLECTION);
      const patientId = new ObjectId(patientIdStr);
      const existing = await collection.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        response.status(404).json({ success: false, message: "Diagnostic booking not found." });
        return;
      }
      // Ownership — কেবল owning patient।
      if (!(existing.patientId instanceof ObjectId) || !existing.patientId.equals(patientId)) {
        response.status(403).json({ success: false, message: "Only the owning patient can cancel." });
        return;
      }
      if (!canTransitionDiagnosticBooking(existing.status, "cancelled")) {
        response.status(409).json({
          success: false,
          message: `Cannot cancel a booking in ${existing.status} state.`,
        });
        return;
      }
      const now = new Date();
      const cancelUpdate: Record<string, unknown> = {
        $set: {
          status: "cancelled",
          cancelledAt: now,
          cancellationReason: parsed.data.reason ?? "Cancelled by patient",
          updatedAt: now,
        },
        $push: { statusHistory: { status: "cancelled", at: now } },
      };
      const updated = await collection.findOneAndUpdate(
        { _id: existing._id, patientId, status: existing.status },
        cancelUpdate,
        { returnDocument: "after" },
      );
      if (!updated) {
        response.status(409).json({ success: false, message: "Booking status changed. Please refresh." });
        return;
      }
      response.json({ success: true, data: serializeDiagnosticBooking(updated) });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
