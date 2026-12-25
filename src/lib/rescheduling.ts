import { MongoServerError, ObjectId, type Db, type Document, type MongoClient } from "mongodb";

import {
  APPOINTMENT_COLLECTION,
  acquireAppointmentLifecycleGuard,
  ensureAppointmentIndexes,
  MAX_APPOINTMENT_RESCHEDULES,
  RESCHEDULE_MIN_NOTICE_MS,
} from "./appointments.js";
import {
  ensureConsultationMeetingIndexes,
  CONSULTATION_MEETING_COLLECTION,
} from "./consultation-meetings.js";
import {
  ensurePaymentIndexes,
  PAYMENT_COLLECTION,
  PAYMENT_CURRENCY,
} from "./payments.js";
import { ensureScheduleIndexes, SCHEDULE_COLLECTION } from "./slots.js";
import {
  ensureScheduleExceptionIndexes,
  findBlockingException,
} from "./schedule-exceptions.js";

export type RescheduleFailure =
  | "not_found"
  | "invalid_status"
  | "too_soon"
  | "reschedule_limit"
  | "hold_expired"
  | "payment_in_progress"
  | "payment_required"
  | "meeting_exists"
  | "invalid_slot"
  | "slot_conflict";

export interface ExpiredPendingAppointment {
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
}

interface AppointmentScheduleSnapshot {
  slotId: string;
  localDate: string;
  start: string;
  end: string;
  startAt: Date;
  endAt: Date;
}

interface AppointmentRescheduleHistoryEntry {
  version: number;
  from: AppointmentScheduleSnapshot;
  to: AppointmentScheduleSnapshot;
  rescheduledAt: Date;
}

interface ReschedulableAppointment extends Document {
  rescheduleHistory?: AppointmentRescheduleHistoryEntry[];
}

export type RescheduleResult =
  | { ok: false; reason: RescheduleFailure }
  | {
      ok: true;
      appointmentId: ObjectId;
      patientId: ObjectId;
      doctorUserId: ObjectId;
      rescheduleCount: number;
      appointment: Document;
      expiredAppointments: ExpiredPendingAppointment[];
    };

class RescheduleAbortError extends Error {
  constructor(readonly reason: RescheduleFailure) {
    super("Appointment reschedule transaction was aborted.");
    this.name = "RescheduleAbortError";
  }
}

function abortReschedule(reason: RescheduleFailure): never {
  throw new RescheduleAbortError(reason);
}

function isTransactionConflict(error: unknown): boolean {
  return (
    error instanceof MongoServerError &&
    (error.code === 112 ||
      error.code === 251 ||
      error.hasErrorLabel("TransientTransactionError"))
  );
}

function getDate(value: unknown): Date | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  return undefined;
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function findSlot(schedule: Document, slotId: string): Record<string, unknown> | undefined {
  if (!Array.isArray(schedule.slots)) return undefined;
  return schedule.slots.find((slot): slot is Record<string, unknown> => {
    const record = getRecord(slot);
    return record?.slotId === slotId;
  });
}

function hasExpiredHold(slot: Record<string, unknown>, now: Date): boolean {
  if (slot.state !== "held") return false;
  const expiresAt = getDate(slot.expiresAt);
  return Boolean(expiresAt && expiresAt.getTime() <= now.getTime());
}

function getLifecycleVersionFilter(appointment: Document): Document {
  if (appointment.lifecycleVersion === undefined) {
    return { lifecycleVersion: { $exists: false } };
  }
  return Number.isSafeInteger(appointment.lifecycleVersion) && appointment.lifecycleVersion >= 0
    ? { lifecycleVersion: appointment.lifecycleVersion }
    : { lifecycleVersion: "__invalid_lifecycle_version__" };
}

function getRescheduleCount(appointment: Document): number | undefined {
  if (appointment.rescheduleCount === undefined) return 0;
  return Number.isSafeInteger(appointment.rescheduleCount) && appointment.rescheduleCount >= 0
    ? appointment.rescheduleCount
    : undefined;
}

function getExpectedRescheduleCountFilter(appointment: Document, count: number): Document {
  return appointment.rescheduleCount === undefined
    ? { rescheduleCount: { $exists: false } }
    : { rescheduleCount: count };
}

function paymentIsVerifiedForAppointment(
  payment: Document | null,
  appointment: Document,
  patientId: ObjectId,
): boolean {
  return Boolean(
    payment &&
      payment.paymentStatus === "paid" &&
      payment.appointmentId instanceof ObjectId &&
      payment.appointmentId.equals(appointment._id) &&
      payment.patientId instanceof ObjectId &&
      payment.patientId.equals(patientId) &&
      payment.doctorId instanceof ObjectId &&
      payment.doctorId.equals(appointment.doctorId) &&
      typeof appointment.fee === "number" &&
      payment.amount === appointment.fee &&
      payment.currency === PAYMENT_CURRENCY &&
      payment.validatedAt instanceof Date &&
      payment.reconciliationRequired !== true,
  );
}

export async function rescheduleAppointment(
  client: MongoClient,
  db: Db,
  patientId: ObjectId,
  appointmentId: ObjectId,
  destinationSlotId: string,
  now = new Date(),
): Promise<RescheduleResult> {
  await Promise.all([
    ensureAppointmentIndexes(db),
    ensureScheduleIndexes(db),
    ensurePaymentIndexes(db),
    ensureConsultationMeetingIndexes(db),
    // Transaction শুরুর আগেই exception index তৈরি — transaction-এর ভিতরে index তৈরি নিষিদ্ধ।
    ensureScheduleExceptionIndexes(db),
  ]);

  const session = client.startSession();
  try {
    try {
      const result = await session.withTransaction(async (): Promise<RescheduleResult> => {
        const appointments = db.collection<ReschedulableAppointment>(APPOINTMENT_COLLECTION);
        const schedules = db.collection(SCHEDULE_COLLECTION);
        const appointment = await appointments.findOne(
          { _id: appointmentId, patientId },
          { session },
        );
        if (!appointment) abortReschedule("not_found");

        if (appointment.status !== "pending" && appointment.status !== "confirmed") {
          abortReschedule("invalid_status");
        }

        const oldStartAt = getDate(appointment.startAt);
        const minimumStartAt = new Date(now.getTime() + RESCHEDULE_MIN_NOTICE_MS);
        if (!oldStartAt || oldStartAt.getTime() < minimumStartAt.getTime()) {
          abortReschedule("too_soon");
        }

        const rescheduleCount = getRescheduleCount(appointment);
        if (rescheduleCount === undefined) abortReschedule("invalid_status");
        if (rescheduleCount >= MAX_APPOINTMENT_RESCHEDULES) {
          abortReschedule("reschedule_limit");
        }
        if (!Array.isArray(appointment.rescheduleHistory) && appointment.rescheduleHistory !== undefined) {
          abortReschedule("invalid_status");
        }
        const priorRescheduleHistory = appointment.rescheduleHistory ?? [];

        const isPending = appointment.status === "pending";
        const holdExpiresAt = isPending ? getDate(appointment.holdExpiresAt) : undefined;
        if (isPending && (!holdExpiresAt || holdExpiresAt.getTime() <= now.getTime())) {
          abortReschedule("hold_expired");
        }

        if (
          !(appointment.doctorId instanceof ObjectId) ||
          !(appointment.doctorUserId instanceof ObjectId) ||
          typeof appointment.slotId !== "string" ||
          typeof appointment.mode !== "string" ||
          typeof appointment.start !== "string" ||
          typeof appointment.end !== "string" ||
          typeof appointment.fee !== "number" ||
          !Number.isFinite(appointment.fee)
        ) {
          abortReschedule("invalid_status");
        }

        const payments = db.collection(PAYMENT_COLLECTION);
        if (isPending) {
          const inFlightPayment = await payments.findOne(
            { appointmentId, patientId, paymentStatus: "initiated" },
            { projection: { _id: 1 }, session },
          );
          if (inFlightPayment) abortReschedule("payment_in_progress");
        } else {
          const verifiedPayment = await payments.findOne(
            { appointmentId, patientId, paymentStatus: "paid" },
            { session },
          );
          if (!paymentIsVerifiedForAppointment(verifiedPayment, appointment, patientId)) {
            abortReschedule("payment_required");
          }
        }

        if (appointment.mode === "online") {
          const existingMeeting = await db
            .collection(CONSULTATION_MEETING_COLLECTION)
            .findOne({ appointmentId }, { projection: { _id: 1 }, session });
          if (existingMeeting) abortReschedule("meeting_exists");
        }

        const currentSlotId = String(appointment.slotId);
        if (destinationSlotId === currentSlotId) abortReschedule("invalid_slot");

        const oldSchedule = await schedules.findOne(
          { doctorId: appointment.doctorId, "slots.slotId": currentSlotId },
          { session },
        );
        const destinationSchedule = await schedules.findOne(
          { doctorId: appointment.doctorId, "slots.slotId": destinationSlotId },
          { session },
        );
        const oldSlot = oldSchedule ? findSlot(oldSchedule, currentSlotId) : undefined;
        const destinationSlot = destinationSchedule
          ? findSlot(destinationSchedule, destinationSlotId)
          : undefined;
        if (!oldSchedule || !oldSlot || !destinationSchedule || !destinationSlot) {
          abortReschedule("invalid_slot");
        }

        const expectedOldState = isPending ? "held" : "booked";
        const oldEndAt = getDate(appointment.endAt);
        if (
          !oldEndAt ||
          oldEndAt.getTime() <= oldStartAt.getTime() ||
          getDate(oldSlot.startAt)?.getTime() !== oldStartAt.getTime() ||
          getDate(oldSlot.endAt)?.getTime() !== oldEndAt.getTime() ||
          oldSlot.start !== appointment.start ||
          oldSlot.end !== appointment.end ||
          (appointment.localDate !== undefined && appointment.localDate !== oldSchedule.localDate) ||
          oldSlot.mode !== appointment.mode ||
          oldSlot.fee !== appointment.fee ||
          oldSlot.state !== expectedOldState ||
          (isPending &&
            (!(oldSlot.holdOwner instanceof ObjectId) ||
              !oldSlot.holdOwner.equals(patientId) ||
              !getDate(oldSlot.expiresAt) ||
              getDate(oldSlot.expiresAt)?.getTime() !== holdExpiresAt?.getTime()))
        ) {
          abortReschedule("hold_expired");
        }

        const destinationStartAt = getDate(destinationSlot.startAt);
        const destinationEndAt = getDate(destinationSlot.endAt);
        const destinationIsAvailable =
          destinationSlot.state === "available" || hasExpiredHold(destinationSlot, now);
        if (
          !destinationIsAvailable ||
          !destinationStartAt ||
          !destinationEndAt ||
          destinationStartAt.getTime() < minimumStartAt.getTime() ||
          destinationEndAt.getTime() <= destinationStartAt.getTime() ||
          destinationSlot.mode !== appointment.mode ||
          destinationSlot.fee !== appointment.fee ||
          typeof destinationSlot.start !== "string" ||
          typeof destinationSlot.end !== "string" ||
          typeof destinationSchedule.localDate !== "string"
        ) {
          abortReschedule("invalid_slot");
        }

        // Doctor-এর leave/custom-hour exception থাকলে সেই সময়ে reschedule নেওয়া যাবে না।
        const blockingException = await findBlockingException(
          db,
          appointment.doctorId as ObjectId,
          destinationSchedule.localDate,
          { start: destinationSlot.start, end: destinationSlot.end },
        );
        if (blockingException) {
          abortReschedule("invalid_slot");
        }

        const lifecycleVersionFilter = getLifecycleVersionFilter(appointment);
        const rescheduleCountFilter = getExpectedRescheduleCountFilter(
          appointment,
          rescheduleCount,
        );
        const guardAcquired = await acquireAppointmentLifecycleGuard(
          db,
          session,
          {
            _id: appointmentId,
            patientId,
            status: appointment.status,
            slotId: currentSlotId,
            startAt: oldStartAt,
            ...lifecycleVersionFilter,
            ...rescheduleCountFilter,
            ...(isPending ? { holdExpiresAt } : {}),
          },
          now,
        );
        if (!guardAcquired) abortReschedule("slot_conflict");

        const expiredAppointments: ExpiredPendingAppointment[] = [];
        if (hasExpiredHold(destinationSlot, now)) {
          const staleFilter = {
            doctorId: appointment.doctorId,
            slotId: destinationSlotId,
            status: "pending",
            _id: { $ne: appointmentId },
            $or: [
              { holdExpiresAt: { $lte: now } },
              { holdExpiresAt: { $exists: false } },
            ],
          };
          const stale = await appointments.find(staleFilter, {
            projection: { patientId: 1, doctorUserId: 1 },
            session,
          }).toArray();
          for (const staleAppointment of stale) {
            if (
              staleAppointment._id instanceof ObjectId &&
              staleAppointment.patientId instanceof ObjectId &&
              staleAppointment.doctorUserId instanceof ObjectId
            ) {
              expiredAppointments.push({
                appointmentId: staleAppointment._id,
                patientId: staleAppointment.patientId,
                doctorUserId: staleAppointment.doctorUserId,
              });
            }
          }
          await appointments.updateMany(
            staleFilter,
            {
              $set: {
                status: "cancelled",
                cancellationReason: "Hold expired",
                cancelledAt: now,
                updatedAt: now,
              },
              $inc: { lifecycleVersion: 1 },
            },
            { session },
          );
        }

        const reservationState = isPending ? "held" : "booked";
        const reservation = await schedules.updateOne(
          {
            _id: destinationSchedule._id,
            doctorId: appointment.doctorId,
            slots: {
              $elemMatch: {
                slotId: destinationSlotId,
                startAt: { $gte: minimumStartAt },
                mode: appointment.mode,
                fee: appointment.fee,
                $or: [
                  { state: "available" },
                  { state: "held", expiresAt: { $lte: now } },
                ],
              },
            },
          },
          {
            $set: {
              "slots.$.state": reservationState,
              "slots.$.holdOwner": isPending ? patientId : null,
              "slots.$.expiresAt": isPending ? holdExpiresAt : null,
              "slots.$.updatedAt": now,
              updatedAt: now,
            },
          },
          { session },
        );
        if (reservation.matchedCount !== 1) abortReschedule("slot_conflict");

        const oldSlotFilter: Document = {
          slotId: currentSlotId,
          state: expectedOldState,
          ...(isPending ? { holdOwner: patientId, expiresAt: holdExpiresAt } : {}),
        };
        const release = await schedules.updateOne(
          {
            _id: oldSchedule._id,
            doctorId: appointment.doctorId,
            slots: { $elemMatch: oldSlotFilter },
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
        if (release.matchedCount !== 1) abortReschedule("slot_conflict");

        const historyEntry = {
          version: rescheduleCount + 1,
          from: {
            slotId: currentSlotId,
            localDate: String(appointment.localDate ?? oldSchedule.localDate),
            start: String(appointment.start),
            end: String(appointment.end),
            startAt: oldStartAt,
            endAt: oldEndAt,
          },
          to: {
            slotId: destinationSlotId,
            localDate: destinationSchedule.localDate,
            start: destinationSlot.start,
            end: destinationSlot.end,
            startAt: destinationStartAt,
            endAt: destinationEndAt,
          },
          rescheduledAt: now,
        };
        const updatedAppointment = await appointments.updateOne(
          {
            _id: appointmentId,
            patientId,
            status: appointment.status,
            slotId: currentSlotId,
            startAt: oldStartAt,
            ...getExpectedRescheduleCountFilter(appointment, rescheduleCount),
          },
          {
            $set: {
              slotId: destinationSlotId,
              localDate: destinationSchedule.localDate,
              start: destinationSlot.start,
              end: destinationSlot.end,
              startAt: destinationStartAt,
              endAt: destinationEndAt,
              ...(isPending ? { holdExpiresAt } : {}),
              rescheduleHistory: [...priorRescheduleHistory, historyEntry],
              updatedAt: now,
            },
            $inc: { rescheduleCount: 1 },
          },
          { session },
        );
        if (updatedAppointment.matchedCount !== 1) abortReschedule("slot_conflict");

        const savedAppointment = await appointments.findOne(
          { _id: appointmentId, patientId },
          { session },
        );
        if (!savedAppointment) abortReschedule("slot_conflict");

        return {
          ok: true,
          appointmentId,
          patientId,
          doctorUserId: appointment.doctorUserId as ObjectId,
          rescheduleCount: rescheduleCount + 1,
          appointment: savedAppointment,
          expiredAppointments,
        };
      });
      return result ?? { ok: false, reason: "slot_conflict" };
    } catch (error) {
      if (error instanceof RescheduleAbortError) {
        return { ok: false, reason: error.reason };
      }
      if (isTransactionConflict(error)) {
        return { ok: false, reason: "slot_conflict" };
      }
      throw error;
    }
  } finally {
    await session.endSession();
  }
}
