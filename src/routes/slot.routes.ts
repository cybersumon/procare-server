import crypto from "node:crypto";
import { Router } from "express";
import { ObjectId, type Db } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  ensureMembershipIndexes,
  findActiveDoctorFacility,
} from "../lib/facility-memberships.js";
import {
  createSlotSchema,
  dhakaDateTimeToUtc,
  ensureScheduleIndexes,
  SCHEDULE_COLLECTION,
  slotDateQuerySchema,
  timeToMinutes,
  updateSlotSchema,
  type SlotMode,
} from "../lib/slots.js";
import { findBlockingException } from "../lib/schedule-exceptions.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
router.use(requireAuth, requireRole("doctor", "operator"));

interface EligibleDoctorProfile {
  _id: ObjectId;
  name: string;
  clinic: string;
  consultationFee: number;
  facilityId: ObjectId | null;
}

export async function getEligibleDoctorProfile(
  db: Db,
  userId: string,
): Promise<EligibleDoctorProfile | null> {
  if (!ObjectId.isValid(userId)) return null;
  const userObjectId = new ObjectId(userId);
  const doc = await db.collection(DOCTOR_COLLECTION).findOne(
    {
      userId: userObjectId,
      verificationStatus: "approved",
      verifiedBadge: true,
    },
    { projection: { name: 1, clinic: 1, consultationFee: 1 } },
  );
  if (!doc) return null;
  // Active doctor affiliation থেকে slot-এর facility নির্ধারণ হয়।
  await ensureMembershipIndexes(db);
  const facilityId = await findActiveDoctorFacility(db, userObjectId);
  return {
    _id: doc._id,
    name: typeof doc.name === "string" ? doc.name : "",
    clinic: typeof doc.clinic === "string" ? doc.clinic : "",
    consultationFee: typeof doc.consultationFee === "number" ? doc.consultationFee : 500,
    facilityId,
  };
}

// ডাক্তার বা operator কেবল নিজের schedule ও slot দেখতে পারবেন।
router.get("/me", async (request, response, next) => {
  try {
    const parsed = slotDateQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid schedule query." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const filter: Record<string, unknown> = { doctorId: doctor._id };
    if (parsed.data.localDate) {
      filter.localDate = parsed.data.localDate;
    } else if (parsed.data.from || parsed.data.to) {
      const range: Record<string, string> = {};
      if (parsed.data.from) range.$gte = parsed.data.from;
      if (parsed.data.to) range.$lte = parsed.data.to;
      filter.localDate = range;
    }

    const schedules = await db
      .collection(SCHEDULE_COLLECTION)
      .find(filter)
      .sort({ localDate: 1 })
      .toArray();

    response.json({
      success: true,
      data: schedules.map(({ _id, doctorId, ...rest }) => ({
        id: String(_id),
        doctorId: String(doctorId),
        ...rest,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// নতুন slot তৈরি — একই দিনে concurrent বা overlapping slot atomic ভাবে আটকাই।
router.post("/", async (request, response, next) => {
  try {
    const parsed = createSlotSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid slot payload." });
      return;
    }

    const { localDate, start, end, mode } = parsed.data;
    const startAt = dhakaDateTimeToUtc(localDate, start);
    const endAt = dhakaDateTimeToUtc(localDate, end);
    const now = new Date();
    if (startAt.getTime() <= now.getTime()) {
      response.status(400).json({ success: false, message: "Cannot create a slot in the past." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    // Leave বা custom-hour exception থাকলে সেই সময়ে slot খোলা যাবে না।
    const blockingException = await findBlockingException(db, doctor._id, localDate, {
      start,
      end,
    });
    if (blockingException) {
      response.status(409).json({
        success: false,
        message: `This time is blocked by a schedule exception: ${blockingException.reason}`,
      });
      return;
    }

    const schedules = db.collection(SCHEDULE_COLLECTION);
    try {
      await schedules.updateOne(
        { doctorId: doctor._id, localDate },
        {
          $setOnInsert: {
            doctorId: doctor._id,
            doctorName: doctor.name,
            clinic: doctor.clinic,
            localDate,
            slots: [],
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      // Concurrent upsert-এ duplicate key এলে বিদ্যমান document-এ পরের ধাপ চলবে।
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === 11000)) {
        throw error;
      }
    }

    const newSlot = {
      slotId: crypto.randomUUID(),
      start,
      end,
      startAt,
      endAt,
      fee: parsed.data.fee ?? doctor.consultationFee,
      mode,
      state: "available" as const,
      holdOwner: null,
      facilityId: doctor.facilityId,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const pushResult = await schedules.updateOne(
      {
        doctorId: doctor._id,
        localDate,
        slots: {
          $not: {
            $elemMatch: {
              start: { $lt: end },
              end: { $gt: start },
            },
          },
        },
      },
      {
        $push: { slots: newSlot } as never,
        $set: { doctorName: doctor.name, clinic: doctor.clinic, updatedAt: now },
      },
    );

    if (pushResult.matchedCount !== 1) {
      response.status(409).json({
        success: false,
        message: "Slot overlaps with an existing schedule slot.",
      });
      return;
    }

    response.status(201).json({
      success: true,
      data: {
        doctorId: String(doctor._id),
        localDate,
        ...newSlot,
      },
    });
  } catch (error) {
    next(error);
  }
});

// কেবল available slot-ই নিজের মালিকানায় edit করা যাবে।
router.patch("/:slotId", async (request, response, next) => {
  try {
    const slotId = request.params.slotId;
    const parsed = updateSlotSchema.safeParse(request.body);
    if (typeof slotId !== "string" || !slotId.trim() || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid slot update request." });
      return;
    }

    const { client, db } = await getMongoConnection();
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const schedules = db.collection(SCHEDULE_COLLECTION);
    const currentSchedule = await schedules.findOne({
      doctorId: doctor._id,
      "slots.slotId": slotId,
    });

    if (!currentSchedule) {
      response.status(404).json({ success: false, message: "Slot not found." });
      return;
    }

    const slotsList = Array.isArray(currentSchedule.slots) ? currentSchedule.slots : [];
    const currentSlot = slotsList.find(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && item.slotId === slotId,
    );

    if (!currentSlot) {
      response.status(404).json({ success: false, message: "Slot not found." });
      return;
    }

    if (currentSlot.state !== "available") {
      response.status(409).json({ success: false, message: "Held or booked slots cannot be modified." });
      return;
    }

    const nextLocalDate = parsed.data.localDate ?? String(currentSchedule.localDate);
    const nextStart = parsed.data.start ?? String(currentSlot.start);
    const nextEnd = parsed.data.end ?? String(currentSlot.end);
    const nextFee = parsed.data.fee ?? Number(currentSlot.fee);
    const nextMode = (parsed.data.mode ?? currentSlot.mode) as SlotMode;

    const duration = timeToMinutes(nextEnd) - timeToMinutes(nextStart);
    if (duration < 10 || duration > 480) {
      response.status(400).json({ success: false, message: "Slot duration must be between 10 minutes and 8 hours." });
      return;
    }

    const nextStartAt = dhakaDateTimeToUtc(nextLocalDate, nextStart);
    const nextEndAt = dhakaDateTimeToUtc(nextLocalDate, nextEnd);
    const now = new Date();
    if (nextStartAt.getTime() <= now.getTime()) {
      response.status(400).json({ success: false, message: "Cannot move a slot into the past." });
      return;
    }

    // Leave বা custom-hour exception-এ পড়লে slot সরানো যাবে না।
    const blockingException = await findBlockingException(db, doctor._id, nextLocalDate, {
      start: nextStart,
      end: nextEnd,
    });
    if (blockingException) {
      response.status(409).json({
        success: false,
        message: `This time is blocked by a schedule exception: ${blockingException.reason}`,
      });
      return;
    }

    if (nextLocalDate === currentSchedule.localDate) {
      const updateResult = await schedules.updateOne(
        {
          _id: currentSchedule._id,
          doctorId: doctor._id,
          slots: {
            $elemMatch: { slotId, state: "available" },
            $not: {
              $elemMatch: {
                slotId: { $ne: slotId },
                start: { $lt: nextEnd },
                end: { $gt: nextStart },
              },
            },
          },
        },
        {
          $set: {
            "slots.$.start": nextStart,
            "slots.$.end": nextEnd,
            "slots.$.startAt": nextStartAt,
            "slots.$.endAt": nextEndAt,
            "slots.$.fee": nextFee,
            "slots.$.mode": nextMode,
            "slots.$.updatedAt": now,
            updatedAt: now,
          },
        },
      );

      if (updateResult.matchedCount !== 1) {
        response.status(409).json({
          success: false,
          message: "Slot cannot be modified due to overlap or booking status.",
        });
        return;
      }
    } else {
      const movedSlot = {
        ...currentSlot,
        start: nextStart,
        end: nextEnd,
        startAt: nextStartAt,
        endAt: nextEndAt,
        fee: nextFee,
        mode: nextMode,
        updatedAt: now,
      };

      const session = client.startSession();
      let conflict = false;
      try {
        await session.withTransaction(async () => {
          const pullResult = await schedules.updateOne(
            {
              _id: currentSchedule._id,
              doctorId: doctor._id,
              slots: { $elemMatch: { slotId, state: "available" } },
            },
            {
              $pull: { slots: { slotId, state: "available" } } as never,
              $set: { updatedAt: now },
            },
            { session },
          );
          if (pullResult.matchedCount !== 1) {
            conflict = true;
            throw new Error("Slot state conflict.");
          }

          await schedules.updateOne(
            { doctorId: doctor._id, localDate: nextLocalDate },
            {
              $setOnInsert: {
                doctorId: doctor._id,
                doctorName: doctor.name,
                facilityId: doctor.facilityId,
                clinic: doctor.clinic,
                localDate: nextLocalDate,
                slots: [],
                createdAt: now,
                updatedAt: now,
              },
            },
            { upsert: true, session },
          );

          const pushResult = await schedules.updateOne(
            {
              doctorId: doctor._id,
              localDate: nextLocalDate,
              slots: {
                $not: {
                  $elemMatch: {
                    start: { $lt: nextEnd },
                    end: { $gt: nextStart },
                  },
                },
              },
            },
            {
              $push: { slots: movedSlot } as never,
              $set: { updatedAt: now },
            },
            { session },
          );

          if (pushResult.matchedCount !== 1) {
            conflict = true;
            throw new Error("Slot overlap conflict.");
          }
        });
      } catch (error) {
        if (conflict) {
          response.status(409).json({
            success: false,
            message: "Slot cannot be moved due to overlap or booking status.",
          });
          return;
        }
        throw error;
      } finally {
        await session.endSession();
      }
    }

    response.json({
      success: true,
      data: {
        slotId,
        localDate: nextLocalDate,
        start: nextStart,
        end: nextEnd,
        startAt: nextStartAt,
        endAt: nextEndAt,
        fee: nextFee,
        mode: nextMode,
        state: "available",
      },
    });
  } catch (error) {
    next(error);
  }
});

// কেবল available slot-ই delete করা যাবে; held বা booked হলে 409।
router.delete("/:slotId", async (request, response, next) => {
  try {
    const slotId = request.params.slotId;
    if (typeof slotId !== "string" || !slotId.trim()) {
      response.status(400).json({ success: false, message: "Invalid slot ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureScheduleIndexes(db);
    const doctor = await getEligibleDoctorProfile(db, request.authUser?.id ?? "");
    if (!doctor) {
      response.status(403).json({ success: false, message: "Verified active doctor profile required." });
      return;
    }

    const schedules = db.collection(SCHEDULE_COLLECTION);
    const existing = await schedules.findOne(
      { doctorId: doctor._id, "slots.slotId": slotId },
      { projection: { _id: 1 } },
    );

    if (!existing) {
      response.status(404).json({ success: false, message: "Slot not found." });
      return;
    }

    const deleteResult = await schedules.updateOne(
      {
        _id: existing._id,
        doctorId: doctor._id,
        slots: { $elemMatch: { slotId, state: "available" } },
      },
      {
        $pull: { slots: { slotId, state: "available" } } as never,
        $set: { updatedAt: new Date() },
      },
    );

    if (deleteResult.matchedCount !== 1) {
      response.status(409).json({ success: false, message: "Held or booked slots cannot be deleted." });
      return;
    }

    response.json({ success: true, slotId });
  } catch (error) {
    next(error);
  }
});

export default router;
