import { Router, type RequestHandler, type Response } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getDailyApiKey } from "../config/env.js";
import {
  APPOINTMENT_COLLECTION,
  appointmentListQuerySchema,
  canAccessAppointment,
  cancelAppointmentSchema,
  canDoctorTransitionStatus,
  createAppointmentSchema,
  doctorAppointmentStatusSchema,
  ensureAppointmentIndexes,
  generateBookingReference,
  HOLD_DURATION_MS,
  rescheduleAppointmentSchema,
  serializeAdminAppointment,
} from "../lib/appointments.js";
import {
  closeConsultationMeeting,
  DailyConfigurationUnavailableError,
  MeetingSetupInProgressError,
  type ConsultationMeetingAppointment,
} from "../lib/consultation-meetings.js";
import { DailyProviderError } from "../lib/daily.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import {
  ensureScheduleExceptionIndexes,
  findBlockingException,
} from "../lib/schedule-exceptions.js";
import {
  DuplicateAppointmentReviewError,
  ReviewAppointmentIncompleteError,
  ReviewAppointmentNotFoundError,
  ReviewAppointmentNotOwnedError,
  reviewSubmissionSchema,
  submitAppointmentReview,
} from "../lib/reviews.js";
import {
  appointmentBookedEvents,
  appointmentCancelledEvents,
  appointmentRescheduledEvents,
  consultationCompletedEvent,
  consultationStartedEvent,
  newReviewEvent,
  persistNotificationsSafely,
} from "../lib/notifications.js";
import { rescheduleAppointment } from "../lib/rescheduling.js";
import { ensureScheduleIndexes, SCHEDULE_COLLECTION } from "../lib/slots.js";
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

router.use(privateNoStore, requireAuth);

function handleMeetingClosureError(error: unknown, response: Response): boolean {
  if (
    error instanceof DailyConfigurationUnavailableError ||
    error instanceof DailyProviderError
  ) {
    response.status(503).json({
      success: false,
      message: "The video meeting could not be closed. Retry the appointment action.",
    });
    return true;
  }
  if (error instanceof MeetingSetupInProgressError) {
    response.status(409).json({
      success: false,
      message: "Meeting setup is in progress. Retry the appointment action shortly.",
    });
    return true;
  }
  return false;
}

function serializeAppointment(doc: Record<string, unknown>) {
  const { _id, patientId, doctorId, doctorUserId, lifecycleVersion, followUpOf, ...rest } = doc;
  void lifecycleVersion;
  return {
    id: String(_id),
    patientId: String(patientId),
    doctorId: String(doctorId),
    doctorUserId: String(doctorUserId),
    ...(followUpOf ? { followUpOf: String(followUpOf) } : {}),
    ...rest,
  };
}

// Patient কেবল নিজের appointments দেখতে পারবেন।
router.get("/me", async (request, response, next) => {
  try {
    const parsed = appointmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid appointment query." });
      return;
    }

    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { page, limit, status } = parsed.data;
    const filter: Record<string, unknown> = { patientId: new ObjectId(userId) };
    if (status) filter.status = status;

    const { db } = await getMongoConnection();
    await ensureAppointmentIndexes(db);
    const col = db.collection(APPOINTMENT_COLLECTION);

    const [items, total] = await Promise.all([
      col.find(filter).sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      col.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map((item) => serializeAppointment(item)),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

// Doctor/Operator কেবল নিজের নির্ধারিত appointment queue দেখতে পারবেন।
router.get("/doctor/queue", requireRole("doctor", "operator"), async (request, response, next) => {
  try {
    const parsed = appointmentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid queue query." });
      return;
    }

    const userId = request.authUser?.id;
    if (!userId || !ObjectId.isValid(userId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { page, limit, status } = parsed.data;
    const filter: Record<string, unknown> = { doctorUserId: new ObjectId(userId) };
    if (status) filter.status = status;

    const { db } = await getMongoConnection();
    await ensureAppointmentIndexes(db);
    const col = db.collection(APPOINTMENT_COLLECTION);

    const [items, total] = await Promise.all([
      col.find(filter).sort({ startAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).toArray(),
      col.countDocuments(filter),
    ]);

    response.json({
      success: true,
      data: items.map((item) => serializeAppointment(item)),
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
});

// কেবল সংশ্লিষ্ট patient, assigned doctor বা admin নির্দিষ্ট appointment দেখতে পারবেন।
router.get("/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid appointment ID." });
      return;
    }

    const { db } = await getMongoConnection();
    await ensureAppointmentIndexes(db);
    const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne({ _id: new ObjectId(id) });

    if (!appointment) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    const actorId = request.authUser?.id;
    const actorRole = request.authUser?.role ?? "";
    const isAdmin = actorRole === "admin";

    // Ownership predicate এক জায়গায় — patient/doctor/admin নিয়ম একই থাকে।
    if (
      !actorId ||
      !canAccessAppointment(
        { id: actorId, role: actorRole },
        {
          patientId: appointment.patientId,
          doctorUserId: appointment.doctorUserId,
        },
      )
    ) {
      response.status(403).json({ success: false, message: "Access denied." });
      return;
    }

    response.json({
      success: true,
      data: isAdmin ? serializeAdminAppointment(appointment) : serializeAppointment(appointment),
    });
  } catch (error) {
    next(error);
  }
});

// Patient identity and doctor identity come from the authenticated user and stored appointment.
router.post("/:id/review", requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = reviewSubmissionSchema.safeParse(request.body);
    const patientId = request.authUser?.id;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid review request." });
      return;
    }
    if (!patientId || !ObjectId.isValid(patientId)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const data = await submitAppointmentReview(
      db,
      new ObjectId(id),
      new ObjectId(patientId),
      parsed.data,
    );
    try {
      const appointment = await db.collection(APPOINTMENT_COLLECTION).findOne(
        { _id: new ObjectId(id) },
        { projection: { doctorUserId: 1 } },
      );
      if (appointment?.doctorUserId instanceof ObjectId && ObjectId.isValid(data.id)) {
        await persistNotificationsSafely(db, [
          newReviewEvent({
            reviewId: new ObjectId(data.id),
            doctorUserId: appointment.doctorUserId,
          }),
        ]);
      } else {
        console.warn("Review notification recipient was unavailable.");
      }
    } catch {
      console.warn("Review notification preparation failed.");
    }
    response.status(201).json({ success: true, data });
  } catch (error) {
    if (error instanceof ReviewAppointmentNotFoundError) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }
    if (error instanceof ReviewAppointmentNotOwnedError) {
      response.status(403).json({ success: false, message: "Only the appointment owner can submit a review." });
      return;
    }
    if (error instanceof ReviewAppointmentIncompleteError) {
      response.status(409).json({ success: false, message: "Only completed appointments can be reviewed." });
      return;
    }
    if (error instanceof DuplicateAppointmentReviewError) {
      response.status(409).json({ success: false, message: "This appointment has already been reviewed." });
      return;
    }
    next(error);
  }
});

// Atomic slot hold ও Pending appointment একই MongoDB transaction-এ তৈরি করি।
router.post("/", requireRole("user", "doctor", "operator"), async (request, response, next) => {
  try {
    const parsed = createAppointmentSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid appointment payload." });
      return;
    }

    const patientIdStr = request.authUser?.id;
    if (!patientIdStr || !ObjectId.isValid(patientIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const patientId = new ObjectId(patientIdStr);
    const doctorId = new ObjectId(parsed.data.doctorId);
    const { slotId, reason } = parsed.data;

    const { client, db } = await getMongoConnection();
    await Promise.all([
      ensureScheduleIndexes(db),
      ensureAppointmentIndexes(db),
      // Transaction শুরুর আগেই exception index তৈরি — transaction-এর ভিতরে index তৈরি নিষিদ্ধ।
      ensureScheduleExceptionIndexes(db),
    ]);

    const [eligibleDoctor] = await db
      .collection(DOCTOR_COLLECTION)
      .aggregate([
        {
          $match: {
            _id: doctorId,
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
        {
          $project: {
            userId: 1,
            name: 1,
            clinic: 1,
            consultationFee: 1,
          },
        },
      ])
      .toArray();

    if (!eligibleDoctor || !(eligibleDoctor.userId instanceof ObjectId)) {
      response.status(404).json({ success: false, message: "Eligible doctor not found." });
      return;
    }

    if (eligibleDoctor.userId.equals(patientId)) {
      response.status(403).json({ success: false, message: "Cannot book an appointment with yourself." });
      return;
    }

    // Follow-up reference দিলে মূল appointment-এর মালিকানা, status ও doctor মিলিয়ে দেখি।
    let followUpOfId: ObjectId | null = null;
    if (parsed.data.followUpOf) {
      followUpOfId = new ObjectId(parsed.data.followUpOf);
      const original = await db
        .collection(APPOINTMENT_COLLECTION)
        .findOne({ _id: followUpOfId });
      if (!original) {
        response.status(404).json({ success: false, message: "Original appointment not found." });
        return;
      }
      if (!(original.patientId instanceof ObjectId) || !original.patientId.equals(patientId)) {
        response.status(403).json({
          success: false,
          message: "Only the patient who attended the original appointment can book a follow-up.",
        });
        return;
      }
      if (original.status !== "completed") {
        response.status(409).json({
          success: false,
          message: "Follow-up can only be booked from a completed appointment.",
        });
        return;
      }
      if (!(original.doctorId instanceof ObjectId) || !original.doctorId.equals(doctorId)) {
        response.status(400).json({
          success: false,
          message: "Follow-up must be booked with the original doctor.",
        });
        return;
      }
    }

    const schedules = db.collection(SCHEDULE_COLLECTION);
    const appointments = db.collection(APPOINTMENT_COLLECTION);
    const now = new Date();
    const holdExpiresAt = new Date(now.getTime() + HOLD_DURATION_MS);

    let createdDoc: Record<string, unknown> | undefined;
    let conflictMessage: string | undefined;
    let notFoundMessage: string | undefined;
    let badRequestMessage: string | undefined;

    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        createdDoc = undefined;
        const heldSchedule = await schedules.findOneAndUpdate(
          {
            doctorId,
            slots: {
              $elemMatch: {
                slotId,
                startAt: { $gt: now },
                $or: [
                  { state: "available" },
                  { state: "held", expiresAt: { $lte: now } },
                ],
              },
            },
          },
          {
            $set: {
              "slots.$.state": "held",
              "slots.$.holdOwner": patientId,
              "slots.$.expiresAt": holdExpiresAt,
              "slots.$.updatedAt": now,
              updatedAt: now,
            },
          },
          { returnDocument: "after", session },
        );

        if (!heldSchedule) {
          const existingSchedule = await schedules.findOne(
            { doctorId, "slots.slotId": slotId },
            { projection: { slots: 1 }, session },
          );
          const targetSlot = Array.isArray(existingSchedule?.slots)
            ? existingSchedule.slots.find(
                (s): s is Record<string, unknown> =>
                  typeof s === "object" && s !== null && s.slotId === slotId,
              )
            : undefined;

          if (!targetSlot) {
            notFoundMessage = "Slot not found.";
          } else {
            const startAt = targetSlot.startAt instanceof Date ? targetSlot.startAt : new Date(String(targetSlot.startAt));
            if (Number.isNaN(startAt.getTime()) || startAt.getTime() <= now.getTime()) {
              badRequestMessage = "Cannot book a past slot.";
            } else {
              conflictMessage = "Slot is currently held or already booked.";
            }
          }
          throw new Error("Abort booking transaction");
        }

        const matchedSlot = Array.isArray(heldSchedule.slots)
          ? heldSchedule.slots.find(
              (s): s is Record<string, unknown> =>
                typeof s === "object" && s !== null && s.slotId === slotId,
            )
          : undefined;

        if (!matchedSlot) {
          notFoundMessage = "Slot not found.";
          throw new Error("Abort booking transaction");
        }

        // Doctor-এর leave/custom-hour exception থাকলে সেই সময়ে booking নেওয়া যাবে না।
        const blockingException = await findBlockingException(
          db,
          doctorId,
          String(heldSchedule.localDate),
          { start: String(matchedSlot.start), end: String(matchedSlot.end) },
        );
        if (blockingException) {
          conflictMessage = `This time is blocked by a schedule exception: ${blockingException.reason}`;
          throw new Error("Abort booking transaction");
        }

        // Client facilityId দিলে slot-এর facilityId-এর সাথে মিলতে হবে — ভুল facility-তে booking বন্ধ।
        if (parsed.data.facilityId) {
          const slotFacilityId =
            matchedSlot.facilityId instanceof ObjectId
              ? matchedSlot.facilityId
              : heldSchedule.facilityId instanceof ObjectId
                ? heldSchedule.facilityId
                : null;
          if (!slotFacilityId || slotFacilityId.toHexString() !== parsed.data.facilityId) {
            conflictMessage = "Slot does not belong to the selected facility.";
            throw new Error("Abort booking transaction");
          }
        }

        // মেয়াদোত্তীর্ণ hold পুনরায় দখল করার আগে পুরোনো pending appointment বন্ধ করি।
        await appointments.updateMany(
          { doctorId, slotId, status: "pending" },
          {
            $set: {
              status: "cancelled",
              cancellationReason: "Hold expired",
              cancelledAt: now,
              updatedAt: now,
            },
          },
          { session },
        );

        const authoritativeFee =
          typeof matchedSlot.fee === "number"
            ? matchedSlot.fee
            : typeof eligibleDoctor.consultationFee === "number"
              ? eligibleDoctor.consultationFee
              : 500;

        const newAppointmentId = new ObjectId();
        // Slot বা schedule-এর facilityId appointment-এ snapshot করি — facility analytics ও linkage-এর জন্য।
        const facilityId =
          matchedSlot.facilityId instanceof ObjectId
            ? matchedSlot.facilityId
            : heldSchedule.facilityId instanceof ObjectId
              ? heldSchedule.facilityId
              : null;
        const docToInsert = {
          _id: newAppointmentId,
          bookingReference: generateBookingReference(),
          patientId,
          doctorId,
          doctorUserId: eligibleDoctor.userId,
          slotId,
          facilityId,
          localDate: String(heldSchedule.localDate),
          start: String(matchedSlot.start),
          end: String(matchedSlot.end),
          startAt: matchedSlot.startAt,
          endAt: matchedSlot.endAt,
          doctorName: String(eligibleDoctor.name),
          clinic: String(eligibleDoctor.clinic),
          fee: authoritativeFee,
          mode: matchedSlot.mode,
          reason,
          status: "pending" as const,
          attendance: "pending" as const,
          holdExpiresAt,
          cancelledAt: null,
          cancellationReason: null,
          lifecycleVersion: 0,
          rescheduleCount: 0,
          rescheduleHistory: [],
          followUpOf: followUpOfId,
          createdAt: now,
          updatedAt: now,
        };

        await appointments.insertOne(docToInsert, { session });
        createdDoc = docToInsert;
      });
    } catch (error) {
      if (notFoundMessage) {
        response.status(404).json({ success: false, message: notFoundMessage });
        return;
      }
      if (badRequestMessage) {
        response.status(400).json({ success: false, message: badRequestMessage });
        return;
      }
      if (conflictMessage) {
        response.status(409).json({ success: false, message: conflictMessage });
        return;
      }
      throw error;
    } finally {
      await session.endSession();
    }

    if (!createdDoc) {
      response.status(500).json({ success: false, message: "Could not create appointment." });
      return;
    }

    try {
      const expiredAppointments = await appointments.find(
        {
          doctorId,
          slotId,
          status: "cancelled",
          cancelledAt: now,
          cancellationReason: "Hold expired",
        },
        { projection: { patientId: 1, doctorUserId: 1 } },
      ).toArray();
      for (const appointment of expiredAppointments) {
        if (
          appointment._id instanceof ObjectId &&
          appointment.patientId instanceof ObjectId &&
          appointment.doctorUserId instanceof ObjectId
        ) {
          await persistNotificationsSafely(db, appointmentCancelledEvents({
            appointmentId: appointment._id,
            patientId: appointment.patientId,
            doctorUserId: appointment.doctorUserId,
          }));
        }
      }
    } catch {
      console.warn("Expired appointment notification preparation failed.");
    }

    if (createdDoc._id instanceof ObjectId) {
      await persistNotificationsSafely(db, appointmentBookedEvents({
        appointmentId: createdDoc._id,
        patientId,
        doctorUserId: eligibleDoctor.userId,
      }));
    }

    response.status(201).json({ success: true, data: serializeAppointment(createdDoc) });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id/reschedule", requireRole("user"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = rescheduleAppointmentSchema.safeParse(request.body);
    const patientIdValue = request.authUser?.id;
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid reschedule request." });
      return;
    }
    if (!patientIdValue || !ObjectId.isValid(patientIdValue)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const patientId = new ObjectId(patientIdValue);
    const appointmentId = new ObjectId(id);
    const { client, db } = await getMongoConnection();
    const result = await rescheduleAppointment(
      client,
      db,
      patientId,
      appointmentId,
      parsed.data.slotId,
    );
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 409;
      const message = result.reason === "not_found"
        ? "Appointment not found."
        : result.reason === "payment_in_progress"
          ? "Appointment cannot be rescheduled while payment is in progress."
          : result.reason === "payment_required"
            ? "A verified paid transaction is required."
            : result.reason === "meeting_exists"
              ? "Online appointment cannot be rescheduled after meeting setup."
              : result.reason === "too_soon"
                ? "Both appointment times must be at least two hours away."
                : result.reason === "reschedule_limit"
                  ? "Appointment has reached its reschedule limit."
                  : result.reason === "hold_expired"
                    ? "The appointment hold is no longer active."
                    : result.reason === "invalid_slot"
                      ? "Destination slot is not eligible."
                      : result.reason === "invalid_status"
                        ? "Appointment is not eligible for rescheduling."
                        : "Destination slot is no longer available.";
      response.status(status).json({ success: false, message });
      return;
    }

    for (const expiredAppointment of result.expiredAppointments) {
      await persistNotificationsSafely(db, appointmentCancelledEvents(expiredAppointment));
    }
    await persistNotificationsSafely(db, appointmentRescheduledEvents({
      appointmentId: result.appointmentId,
      patientId: result.patientId,
      doctorUserId: result.doctorUserId,
      rescheduleCount: result.rescheduleCount,
    }));

    response.json({
      success: true,
      data: serializeAppointment(result.appointment),
    });
  } catch (error) {
    next(error);
  }
});

// কেবল owning patient নিজের Pending appointment বাতিল করে নিজস্ব hold ছাড়তে পারবেন।
router.patch("/:id/cancel", async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = cancelAppointmentSchema.safeParse(request.body ?? {});
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid cancellation request." });
      return;
    }

    const patientIdStr = request.authUser?.id;
    if (!patientIdStr || !ObjectId.isValid(patientIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const appointmentId = new ObjectId(id);
    const patientId = new ObjectId(patientIdStr);
    const { client, db } = await getMongoConnection();
    await Promise.all([ensureAppointmentIndexes(db), ensureScheduleIndexes(db)]);

    const appointments = db.collection(APPOINTMENT_COLLECTION);
    const schedules = db.collection(SCHEDULE_COLLECTION);
    const existing = await db
      .collection<ConsultationMeetingAppointment>(APPOINTMENT_COLLECTION)
      .findOne({ _id: appointmentId });

    if (!existing) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    if (!(existing.patientId instanceof ObjectId) || !existing.patientId.equals(patientId)) {
      response.status(403).json({ success: false, message: "Only the owning patient can cancel this appointment." });
      return;
    }

    if (existing.status !== "pending") {
      response.status(409).json({ success: false, message: "Only pending appointments can be cancelled." });
      return;
    }

    try {
      await closeConsultationMeeting(db, existing, getDailyApiKey());
    } catch (error) {
      if (handleMeetingClosureError(error, response)) return;
      throw error;
    }

    const now = new Date();
    const session = client.startSession();
    let conflict = false;
    try {
      await session.withTransaction(async () => {
        const cancelResult = await appointments.updateOne(
          { _id: appointmentId, patientId, status: "pending" },
          {
            $set: {
              status: "cancelled",
              cancelledAt: now,
              cancellationReason: parsed.data.reason ?? "Cancelled by patient",
              updatedAt: now,
            },
            $inc: { lifecycleVersion: 1 },
          },
          { session },
        );
        if (cancelResult.matchedCount !== 1) {
          conflict = true;
          throw new Error("Appointment status conflict.");
        }

        // কেবল নিজস্ব active hold-ই release করি যাতে অন্য কারো নতুন hold নষ্ট না হয়।
        await schedules.updateOne(
          {
            doctorId: existing.doctorId,
            slots: {
              $elemMatch: {
                slotId: existing.slotId,
                state: "held",
                holdOwner: patientId,
              },
            },
          },
          {
            $set: {
              "slots.$.state": "available",
              "slots.$.holdOwner": null,
              "slots.$.expiresAt": null,
              "slots.$.updatedAt": now,
              updatedAt: now,
            },
          },
          { session },
        );
      });
    } catch (error) {
      if (conflict) {
        response.status(409).json({ success: false, message: "Appointment status conflict." });
        return;
      }
      throw error;
    } finally {
      await session.endSession();
    }

    if (
      existing.patientId instanceof ObjectId &&
      existing.doctorUserId instanceof ObjectId
    ) {
      await persistNotificationsSafely(db, appointmentCancelledEvents({
        appointmentId,
        patientId: existing.patientId,
        doctorUserId: existing.doctorUserId,
      }));
    }

    response.json({ success: true, status: "cancelled" });
  } catch (error) {
    next(error);
  }
});

// কেবল assigned doctor Confirmed -> In-Progress -> Completed করতে পারবেন।
router.patch("/:id/status", requireRole("doctor", "operator"), async (request, response, next) => {
  try {
    const id = request.params.id;
    const parsed = doctorAppointmentStatusSchema.safeParse(request.body);
    if (typeof id !== "string" || !ObjectId.isValid(id) || !parsed.success) {
      response.status(400).json({ success: false, message: "Invalid status update request." });
      return;
    }

    const doctorUserIdStr = request.authUser?.id;
    if (!doctorUserIdStr || !ObjectId.isValid(doctorUserIdStr)) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const appointmentId = new ObjectId(id);
    const doctorUserId = new ObjectId(doctorUserIdStr);
    const { db } = await getMongoConnection();
    await ensureAppointmentIndexes(db);
    const appointments = db.collection(APPOINTMENT_COLLECTION);

    const existing = await db
      .collection<ConsultationMeetingAppointment>(APPOINTMENT_COLLECTION)
      .findOne({ _id: appointmentId });
    if (!existing) {
      response.status(404).json({ success: false, message: "Appointment not found." });
      return;
    }

    if (!(existing.doctorUserId instanceof ObjectId) || !existing.doctorUserId.equals(doctorUserId)) {
      response.status(403).json({ success: false, message: "Only the assigned doctor can update this appointment." });
      return;
    }

    if (!canDoctorTransitionStatus(existing.status, parsed.data.status)) {
      response.status(409).json({ success: false, message: "Invalid appointment status transition." });
      return;
    }

    if (parsed.data.status === "completed") {
      try {
        await closeConsultationMeeting(db, existing, getDailyApiKey());
      } catch (error) {
        if (handleMeetingClosureError(error, response)) return;
        throw error;
      }
    }

    const now = new Date();
    const updateFields: Record<string, unknown> = {
      status: parsed.data.status,
      updatedAt: now,
    };
    if (parsed.data.attendance) {
      updateFields.attendance = parsed.data.attendance;
    }

    const result = await appointments.updateOne(
      { _id: appointmentId, doctorUserId, status: existing.status },
      { $set: updateFields, $inc: { lifecycleVersion: 1 } },
    );

    if (result.matchedCount !== 1) {
      response.status(409).json({ success: false, message: "Appointment status conflict." });
      return;
    }

    if (existing.patientId instanceof ObjectId) {
      const notification = parsed.data.status === "in_progress"
        ? consultationStartedEvent({
            appointmentId,
            patientId: existing.patientId,
          })
        : consultationCompletedEvent({
            appointmentId,
            patientId: existing.patientId,
          });
      await persistNotificationsSafely(db, [notification]);
    }

    response.json({
      success: true,
      status: parsed.data.status,
      ...(parsed.data.attendance ? { attendance: parsed.data.attendance } : {}),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
