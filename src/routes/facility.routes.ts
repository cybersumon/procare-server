import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  ensureFacilityIndexes,
  FACILITY_COLLECTION,
  getPublicFacilitySort,
  publicFacilityQuerySchema,
  serializePublicFacility,
  type FacilityDocument,
} from "../lib/facilities.js";
import {
  ensureMembershipIndexes,
  listActiveDoctorUserIds,
} from "../lib/facility-memberships.js";
import {
  DOCTOR_COLLECTION,
  ensureDoctorIndexes,
  escapeRegex,
  publicDoctorAccountEligibilityStages,
  publicDoctorProjection,
  publicDoctorReviewStatsStages,
} from "../lib/doctor-verification.js";
import { ensureReviewIndexes } from "../lib/reviews.js";
import {
  ensureScheduleIndexes,
  listPublicAvailableSlots,
  slotDateQuerySchema,
} from "../lib/slots.js";
import { DEPARTMENT_COLLECTION, ensureDepartmentIndexes } from "../lib/departments.js";

const router = Router();

// Public discovery — শুধু active facility; audit fields বাদ।
router.get("/", async (request, response, next) => {
  try {
    const parsed = publicFacilityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid facility query." });
      return;
    }

    const { page, limit, search, type, city, department, sort } = parsed.data;
    const filter: Record<string, unknown> = { status: "active" };
    if (type) filter.type = type;
    if (city) filter.city = { $regex: `^${escapeRegex(city)}$`, $options: "i" };
    if (search) {
      filter.$or = [
        { name: { $regex: escapeRegex(search), $options: "i" } },
        { address: { $regex: escapeRegex(search), $options: "i" } },
        { city: { $regex: escapeRegex(search), $options: "i" } },
      ];
    }

    const { db } = await getMongoConnection();
    await Promise.all([ensureFacilityIndexes(db), ensureDepartmentIndexes(db)]);

    // Department filter — specialty থেকে department ID খুঁজে facility filter করি।
    if (department) {
      const dept = await db.collection(DEPARTMENT_COLLECTION).findOne(
        { specialty: { $regex: `^${escapeRegex(department)}$`, $options: "i" }, active: true },
        { projection: { _id: 1 } },
      );
      if (!dept) {
        response.json({ success: true, data: [], total: 0, page, limit });
        return;
      }
      filter.departmentIds = dept._id;
    }

    const facilities = db.collection<FacilityDocument>(FACILITY_COLLECTION);
    const [items, total] = await Promise.all([
      facilities
        .find(filter)
        .sort(getPublicFacilitySort(sort))
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      facilities.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map(serializePublicFacility),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

// Public facility profile — active facility, departments ও affiliated eligible doctors।
router.get("/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const facilityId = new ObjectId(id);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureFacilityIndexes(db),
      ensureMembershipIndexes(db),
      ensureDoctorIndexes(db),
      ensureReviewIndexes(db),
      ensureDepartmentIndexes(db),
    ]);

    const facility = await db
      .collection<FacilityDocument>(FACILITY_COLLECTION)
      .findOne({ _id: facilityId, status: "active" });
    if (!facility) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    const [departments, doctorUserIds] = await Promise.all([
      facility.departmentIds.length > 0
        ? db
            .collection(DEPARTMENT_COLLECTION)
            .find({ _id: { $in: facility.departmentIds }, active: true })
            .project({ _id: 1, specialty: 1 })
            .toArray()
        : Promise.resolve([]),
      listActiveDoctorUserIds(db, facilityId),
    ]);

    const doctors = doctorUserIds.length > 0
      ? await db
          .collection(DOCTOR_COLLECTION)
          .aggregate([
            {
              $match: {
                userId: { $in: doctorUserIds },
                verificationStatus: "approved",
                verifiedBadge: true,
              },
            },
            ...publicDoctorAccountEligibilityStages(),
            ...publicDoctorReviewStatsStages(),
            { $sort: { averageRating: -1, reviewCount: -1, _id: -1 } },
            { $project: publicDoctorProjection },
          ])
          .toArray()
      : [];

    response.json({
      success: true,
      data: {
        ...serializePublicFacility(facility),
        departments: departments.map((d) => ({ id: String(d._id), specialty: d.specialty })),
        doctors,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Facility-র affiliated eligible doctor list।
router.get("/:id/doctors", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid facility ID." });
      return;
    }

    const facilityId = new ObjectId(id);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureFacilityIndexes(db),
      ensureMembershipIndexes(db),
      ensureDoctorIndexes(db),
      ensureReviewIndexes(db),
    ]);

    const facility = await db
      .collection(FACILITY_COLLECTION)
      .findOne({ _id: facilityId, status: "active" }, { projection: { _id: 1 } });
    if (!facility) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    const doctorUserIds = await listActiveDoctorUserIds(db, facilityId);
    const doctors = doctorUserIds.length > 0
      ? await db
          .collection(DOCTOR_COLLECTION)
          .aggregate([
            {
              $match: {
                userId: { $in: doctorUserIds },
                verificationStatus: "approved",
                verifiedBadge: true,
              },
            },
            ...publicDoctorAccountEligibilityStages(),
            ...publicDoctorReviewStatsStages(),
            { $sort: { averageRating: -1, reviewCount: -1, _id: -1 } },
            { $project: publicDoctorProjection },
          ])
          .toArray()
      : [];

    response.json({ success: true, data: doctors });
  } catch (error) {
    next(error);
  }
});

// Facility-র affiliated doctor-দের available slot (optional doctorId filter)।
router.get("/:id/slots", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsedQuery = slotDateQuerySchema.safeParse(request.query);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsedQuery.success) {
      response.status(400).json({ success: false, message: "Invalid facility slot query." });
      return;
    }

    const facilityId = new ObjectId(id);
    const { db } = await getMongoConnection();
    await Promise.all([
      ensureFacilityIndexes(db),
      ensureMembershipIndexes(db),
      ensureDoctorIndexes(db),
      ensureScheduleIndexes(db),
    ]);

    const facility = await db
      .collection(FACILITY_COLLECTION)
      .findOne({ _id: facilityId, status: "active" }, { projection: { _id: 1 } });
    if (!facility) {
      response.status(404).json({ success: false, message: "Facility not found." });
      return;
    }

    const doctorUserIds = await listActiveDoctorUserIds(db, facilityId);
    if (doctorUserIds.length === 0) {
      response.json({ success: true, data: [] });
      return;
    }

    const doctors = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        {
          $match: {
            userId: { $in: doctorUserIds },
            verificationStatus: "approved",
            verifiedBadge: true,
          },
        },
        ...publicDoctorAccountEligibilityStages(),
        { $project: { _id: 1, name: 1 } },
      ])
      .toArray();

    const now = new Date();
    const slots = [];
    for (const doctor of doctors) {
      const doctorSlots = await listPublicAvailableSlots(
        db,
        doctor._id as ObjectId,
        parsedQuery.data,
        now,
      );
      for (const slot of doctorSlots) {
        slots.push({
          ...slot,
          doctorId: String(doctor._id),
          doctorName: String(doctor.name),
        });
      }
    }
    slots.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());

    response.json({ success: true, data: slots });
  } catch (error) {
    next(error);
  }
});

export default router;
