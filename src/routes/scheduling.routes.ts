import crypto from "node:crypto";
import { Router } from "express";
import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { getMongoConnection } from "../config/database.js";
import {
  FACILITY_MEMBERSHIP_COLLECTION,
  ensureMembershipIndexes,
  type FacilityMembershipDocument,
} from "../lib/facility-memberships.js";
import {
  RECURRING_AVAILABILITY_COLLECTION,
  ensureRecurringAvailabilityIndexes,
  recurringAvailabilitySchema,
  serializeRecurringAvailability,
  type RecurringAvailabilityDocument,
} from "../lib/recurring-availability.js";
import {
  SCHEDULE_EXCEPTION_COLLECTION,
  ensureScheduleExceptionIndexes,
  exceptionBlocksSlot,
  scheduleExceptionSchema,
  serializeScheduleException,
  type ScheduleExceptionDocument,
} from "../lib/schedule-exceptions.js";
import {
  MAX_GENERATION_RANGE_DAYS,
  applyGenerationPlan,
  computeGenerationPlan,
  rangeDayCount,
} from "../lib/slot-generation.js";
import {
  SCHEDULE_COLLECTION,
  ensureScheduleIndexes,
  isValidCalendarDate,
} from "../lib/slots.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";
import { getEligibleDoctorProfile } from "./slot.routes.js";

const router = Router();
router.use(requireAuth, requireRole("doctor", "operator"));

const generationRangeSchema = z
  .object({
    from: z.string().trim().refine(isValidCalendarDate, "Invalid from date."),
    to: z.string().trim().refine(isValidCalendarDate, "Invalid to date."),
  })
  .strict()
  .refine((data) => data.to >= data.from, {
    message: "to date cannot be before from date.",
    path: ["to"],
  })
  .refine((data) => rangeDayCount(data.from, data.to) <= MAX_GENERATION_RANGE_DAYS, {
    message: `Date range cannot exceed ${MAX_GENERATION_RANGE_DAYS} days.`,
    path: ["to"],
  });

const exceptionListQuerySchema = z.object({
  from: z.string().trim().refine(isValidCalendarDate, "Invalid from date.").optional(),
  to: z.string().trim().refine(isValidCalendarDate, "Invalid to date.").optional(),
});

/** Doctor-এর active membership আছে এমন facility গুলোই অনুমোদিত। */
async function getAuthorizedFacilityIds(db: Db, userId: ObjectId): Promise<Set<string>> {
  await ensureMembershipIndexes(db);
  const memberships = await db
    .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
    .find({ userId, membershipType: "doctor", status: "active" })
    .toArray();
  return new Set(memberships.map((membership) => String(membership.facilityId)));
}

function validateSessionFacilities(
  sessions: Array<{ facilityId?: string | null }>,
  authorizedFacilityIds: Set<string>,
): string | null {
  for (const session of sessions) {
    if (session.facilityId && !authorizedFacilityIds.has(session.facilityId)) {
      return "Selected facility is not authorized for this doctor.";
    }
  }
  return null;
}

// ───────────────────────────────────────────────
// Authorized facilities (facility selector-এর জন্য)
// ───────────────────────────────────────────────

router.get("/facilities", async (request, response, next) => {
  try {
    const userId = request.authUser?.id ?? "";
    if (!ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureMembershipIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, userId);
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const memberships = await db
      .collection<FacilityMembershipDocument>(FACILITY_MEMBERSHIP_COLLECTION)
      .find({ userId: new ObjectId(userId), membershipType: "doctor", status: "active" })
      .toArray();
    const facilityIds = memberships.map((membership) => membership.facilityId);
    if (facilityIds.length === 0) {
      response.json({ success: true, data: [] });
      return;
    }

    // শুধু active facility গুলোই অনুমোদিত।
    const facilities = await db
      .collection("facilities")
      .find({ _id: { $in: facilityIds }, status: "active" })
      .sort({ name: 1, _id: 1 })
      .toArray();

    response.json({
      success: true,
      data: facilities.map((facility) => ({
        id: String(facility._id),
        name: String(facility.name ?? ""),
        city: String(facility.city ?? ""),
        address: String(facility.address ?? ""),
      })),
    });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Recurring weekly availability
// ───────────────────────────────────────────────

router.get("/recurring", async (request, response, next) => {
  try {
    const { db } = await getMongoConnection();
    await ensureRecurringAvailabilityIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const rules = await db
      .collection<RecurringAvailabilityDocument>(RECURRING_AVAILABILITY_COLLECTION)
      .find({ doctorId: doctor._id })
      .sort({ weekday: 1 })
      .toArray();

    response.json({ success: true, data: rules.map(serializeRecurringAvailability) });
  } catch (error) {
    next(error);
  }
});

router.post("/recurring", async (request, response, next) => {
  try {
    const parsed = recurringAvailabilitySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message ?? "Invalid recurring availability payload.",
      });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureRecurringAvailabilityIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const authorizedFacilityIds = await getAuthorizedFacilityIds(
      db,
      new ObjectId(request.authUser?.id ?? ""),
    );
    const facilityError = validateSessionFacilities(parsed.data.sessions, authorizedFacilityIds);
    if (facilityError) {
      response.status(403).json({ success: false, message: facilityError });
      return;
    }

    const now = new Date();
    const sessions = parsed.data.sessions.map((session) => ({
      sessionId: crypto.randomUUID(),
      start: session.start,
      end: session.end,
      slotDurationMinutes: session.slotDurationMinutes,
      bufferMinutes: session.bufferMinutes,
      mode: session.mode,
      facilityId: session.facilityId ? new ObjectId(session.facilityId) : null,
      fee: session.fee ?? null,
    }));

    const collection = db.collection<RecurringAvailabilityDocument>(RECURRING_AVAILABILITY_COLLECTION);
    const existing = await collection.findOne({
      doctorId: doctor._id,
      weekday: parsed.data.weekday,
    });

    if (existing) {
      await collection.updateOne(
        { _id: existing._id, doctorId: doctor._id },
        {
          $set: {
            sessions,
            effectiveFrom: parsed.data.effectiveFrom,
            effectiveTo: parsed.data.effectiveTo ?? null,
            active: parsed.data.active ?? true,
            doctorName: doctor.name,
            clinic: doctor.clinic,
            updatedAt: now,
          },
        },
      );
      const updated = await collection.findOne({ _id: existing._id });
      response.json({ success: true, data: updated ? serializeRecurringAvailability(updated) : null });
      return;
    }

    const doc: RecurringAvailabilityDocument = {
      _id: new ObjectId(),
      doctorId: doctor._id,
      doctorName: doctor.name,
      clinic: doctor.clinic,
      weekday: parsed.data.weekday,
      sessions,
      effectiveFrom: parsed.data.effectiveFrom,
      effectiveTo: parsed.data.effectiveTo ?? null,
      active: parsed.data.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
    await collection.insertOne(doc);
    response.status(201).json({ success: true, data: serializeRecurringAvailability(doc) });
  } catch (error) {
    next(error);
  }
});

router.patch("/recurring/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = recurringAvailabilitySchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.success ? "Invalid recurring availability ID." : parsed.error.issues[0]?.message,
      });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureRecurringAvailabilityIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const authorizedFacilityIds = await getAuthorizedFacilityIds(
      db,
      new ObjectId(request.authUser?.id ?? ""),
    );
    const facilityError = validateSessionFacilities(parsed.data.sessions, authorizedFacilityIds);
    if (facilityError) {
      response.status(403).json({ success: false, message: facilityError });
      return;
    }

    const collection = db.collection<RecurringAvailabilityDocument>(RECURRING_AVAILABILITY_COLLECTION);
    const existing = await collection.findOne({ _id: new ObjectId(id), doctorId: doctor._id });
    if (!existing) {
      response.status(404).json({ success: false, message: "Recurring availability not found." });
      return;
    }

    const sessions = parsed.data.sessions.map((session) => ({
      sessionId: crypto.randomUUID(),
      start: session.start,
      end: session.end,
      slotDurationMinutes: session.slotDurationMinutes,
      bufferMinutes: session.bufferMinutes,
      mode: session.mode,
      facilityId: session.facilityId ? new ObjectId(session.facilityId) : null,
      fee: session.fee ?? null,
    }));

    await collection.updateOne(
      { _id: existing._id, doctorId: doctor._id },
      {
        $set: {
          weekday: parsed.data.weekday,
          sessions,
          effectiveFrom: parsed.data.effectiveFrom,
          effectiveTo: parsed.data.effectiveTo ?? null,
          active: parsed.data.active ?? true,
          updatedAt: new Date(),
        },
      },
    );
    const updated = await collection.findOne({ _id: existing._id });
    response.json({ success: true, data: updated ? serializeRecurringAvailability(updated) : null });
  } catch (error) {
    next(error);
  }
});

router.delete("/recurring/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid recurring availability ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureRecurringAvailabilityIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const collection = db.collection<RecurringAvailabilityDocument>(RECURRING_AVAILABILITY_COLLECTION);
    const result = await collection.updateOne(
      { _id: new ObjectId(id), doctorId: doctor._id },
      { $set: { active: false, updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
      response.status(404).json({ success: false, message: "Recurring availability not found." });
      return;
    }
    response.json({ success: true, id });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Slot generation (preview + apply)
// ───────────────────────────────────────────────

router.post("/generate/preview", async (request, response, next) => {
  try {
    const parsed = generationRangeSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message ?? "Invalid generation range.",
      });
      return;
    }

    const { db } = await getMongoConnection();
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const plan = await computeGenerationPlan(db, doctor, parsed.data.from, parsed.data.to);
    response.json({
      success: true,
      data: {
        from: plan.from,
        to: plan.to,
        totalToCreate: plan.totalToCreate,
        totalSkippedExisting: plan.totalSkippedExisting,
        totalSkippedException: plan.totalSkippedException,
        totalSkippedPast: plan.totalSkippedPast,
        days: plan.days,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.post("/generate", async (request, response, next) => {
  try {
    const parsed = generationRangeSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message ?? "Invalid generation range.",
      });
      return;
    }

    const { db } = await getMongoConnection();
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const plan = await computeGenerationPlan(db, doctor, parsed.data.from, parsed.data.to);
    const result = await applyGenerationPlan(db, doctor, plan);
    response.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────────────────────────────
// Schedule exceptions (leave / partial / custom hours)
// ───────────────────────────────────────────────

router.get("/exceptions", async (request, response, next) => {
  try {
    const parsed = exceptionListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid exception query." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleExceptionIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const filter: Record<string, unknown> = { doctorId: doctor._id };
    if (parsed.data.from || parsed.data.to) {
      const range: Record<string, string> = {};
      if (parsed.data.from) range.$gte = parsed.data.from;
      if (parsed.data.to) range.$lte = parsed.data.to;
      filter.localDate = range;
    }

    const exceptions = await db
      .collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION)
      .find(filter)
      .sort({ localDate: 1 })
      .toArray();

    response.json({ success: true, data: exceptions.map(serializeScheduleException) });
  } catch (error) {
    next(error);
  }
});

/** Exception সংরক্ষণের আগে booked/held slot-এর সাথে সংঘর্ষ যাচাই করি। */
async function findBlockedAppointments(
  db: Db,
  doctorId: ObjectId,
  localDate: string,
  exception: Pick<ScheduleExceptionDocument, "type" | "start" | "end">,
): Promise<Array<{ slotId: string; start: string; end: string; state: string }>> {
  const schedule = await db
    .collection(SCHEDULE_COLLECTION)
    .findOne({ doctorId, localDate });
  if (!schedule || !Array.isArray(schedule.slots)) return [];
  return schedule.slots
    .filter(
      (slot): slot is { slotId: string; start: string; end: string; state: string } =>
        typeof slot === "object" &&
        slot !== null &&
        typeof slot.start === "string" &&
        typeof slot.end === "string" &&
        (slot.state === "booked" || slot.state === "held"),
    )
    .filter((slot) => exceptionBlocksSlot(exception, slot));
}

router.post("/exceptions", async (request, response, next) => {
  try {
    const parsed = scheduleExceptionSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message ?? "Invalid schedule exception payload.",
      });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleExceptionIndexes(db);
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const blocked = await findBlockedAppointments(db, doctor._id, parsed.data.localDate, {
      type: parsed.data.type,
      start: parsed.data.start ?? null,
      end: parsed.data.end ?? null,
    });
    if (blocked.length > 0) {
      response.status(409).json({
        success: false,
        message: `This exception conflicts with ${blocked.length} booked or held slot(s). Reschedule or cancel those appointments first.`,
        conflicts: blocked,
      });
      return;
    }

    const now = new Date();
    const doc: ScheduleExceptionDocument = {
      _id: new ObjectId(),
      doctorId: doctor._id,
      localDate: parsed.data.localDate,
      type: parsed.data.type,
      start: parsed.data.start ?? null,
      end: parsed.data.end ?? null,
      reason: parsed.data.reason,
      createdAt: now,
      updatedAt: now,
    };
    await db.collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION).insertOne(doc);
    response.status(201).json({ success: true, data: serializeScheduleException(doc) });
  } catch (error) {
    next(error);
  }
});

router.patch("/exceptions/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = scheduleExceptionSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({
        success: false,
        message: parsed.success ? "Invalid exception ID." : parsed.error.issues[0]?.message,
      });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleExceptionIndexes(db);
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const collection = db.collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION);
    const existing = await collection.findOne({ _id: new ObjectId(id), doctorId: doctor._id });
    if (!existing) {
      response.status(404).json({ success: false, message: "Schedule exception not found." });
      return;
    }

    const blocked = await findBlockedAppointments(db, doctor._id, parsed.data.localDate, {
      type: parsed.data.type,
      start: parsed.data.start ?? null,
      end: parsed.data.end ?? null,
    });
    if (blocked.length > 0) {
      response.status(409).json({
        success: false,
        message: `This exception conflicts with ${blocked.length} booked or held slot(s). Reschedule or cancel those appointments first.`,
        conflicts: blocked,
      });
      return;
    }

    await collection.updateOne(
      { _id: existing._id, doctorId: doctor._id },
      {
        $set: {
          localDate: parsed.data.localDate,
          type: parsed.data.type,
          start: parsed.data.start ?? null,
          end: parsed.data.end ?? null,
          reason: parsed.data.reason,
          updatedAt: new Date(),
        },
      },
    );
    const updated = await collection.findOne({ _id: existing._id });
    response.json({ success: true, data: updated ? serializeScheduleException(updated) : null });
  } catch (error) {
    next(error);
  }
});

router.delete("/exceptions/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid exception ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleExceptionIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const result = await db
      .collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION)
      .deleteOne({ _id: new ObjectId(id), doctorId: doctor._id });
    if (result.deletedCount !== 1) {
      response.status(404).json({ success: false, message: "Schedule exception not found." });
      return;
    }
    response.json({ success: true, id });
  } catch (error) {
    next(error);
  }
});

export default router;
