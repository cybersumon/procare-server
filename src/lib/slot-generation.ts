import crypto from "node:crypto";
import { ObjectId, type Db } from "mongodb";

import {
  RECURRING_AVAILABILITY_COLLECTION,
  buildSessionSlotWindows,
  weekdayOfLocalDate,
  type RecurringAvailabilityDocument,
} from "./recurring-availability.js";
import {
  SCHEDULE_EXCEPTION_COLLECTION,
  exceptionBlocksSlot,
  type ScheduleExceptionDocument,
} from "./schedule-exceptions.js";
import {
  SCHEDULE_COLLECTION,
  dhakaDateTimeToUtc,
  ensureScheduleIndexes,
  getTodayDhakaDate,
  type SlotMode,
} from "./slots.js";

export const MAX_GENERATION_RANGE_DAYS = 60;

export interface GenerationDoctorContext {
  _id: ObjectId;
  name: string;
  clinic: string;
  consultationFee: number;
  facilityId: ObjectId | null;
}

export interface GeneratedSlotCandidate {
  localDate: string;
  start: string;
  end: string;
  startAt: Date;
  endAt: Date;
  fee: number;
  mode: SlotMode;
  facilityId: ObjectId | null;
}

export interface GenerationDaySummary {
  localDate: string;
  toCreate: number;
  skippedExisting: number;
  skippedException: number;
  skippedPast: number;
}

export interface GenerationPreview {
  from: string;
  to: string;
  totalToCreate: number;
  totalSkippedExisting: number;
  totalSkippedException: number;
  totalSkippedPast: number;
  days: GenerationDaySummary[];
  candidates: GeneratedSlotCandidate[];
}

/** from/to inclusive তারিখ তালিকা — সর্বোচ্চ MAX_GENERATION_RANGE_DAYS দিন। */
export function enumerateDateRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  const cursor = new Date(Date.UTC(fy, fm - 1, fd));
  const end = new Date(Date.UTC(ty, tm - 1, td));
  while (cursor.getTime() <= end.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

export function rangeDayCount(from: string, to: string): number {
  return enumerateDateRange(from, to).length;
}

interface ExistingSlotShape {
  slotId?: string;
  start: string;
  end: string;
  state?: string;
}

function overlapsExisting(
  existing: ExistingSlotShape[],
  start: string,
  end: string,
): boolean {
  return existing.some((slot) => slot.start < end && slot.end > start);
}

/**
 * Recurring availability + exception + বিদ্যমান schedule থেকে slot candidate হিসাব করি।
 * কোনো DB write করে না — preview ও apply উভয়ই এই ফল ব্যবহার করে।
 */
export async function computeGenerationPlan(
  db: Db,
  doctor: GenerationDoctorContext,
  from: string,
  to: string,
  now = new Date(),
): Promise<GenerationPreview> {
  await ensureScheduleIndexes(db);

  const dates = enumerateDateRange(from, to);
  const todayDhaka = getTodayDhakaDate(now);

  const recurring = await db
    .collection<RecurringAvailabilityDocument>(RECURRING_AVAILABILITY_COLLECTION)
    .find({ doctorId: doctor._id, active: { $ne: false } })
    .toArray();

  const exceptions = await db
    .collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION)
    .find({ doctorId: doctor._id, localDate: { $gte: from, $lte: to } })
    .toArray();

  const existingSchedules = await db
    .collection(SCHEDULE_COLLECTION)
    .find({ doctorId: doctor._id, localDate: { $gte: from, $lte: to } })
    .toArray();

  const existingByDate = new Map<string, ExistingSlotShape[]>();
  for (const schedule of existingSchedules) {
    const localDate = String(schedule.localDate ?? "");
    const slots = Array.isArray(schedule.slots) ? schedule.slots : [];
    existingByDate.set(
      localDate,
      slots
        .filter(
          (slot): slot is ExistingSlotShape =>
            typeof slot === "object" &&
            slot !== null &&
            typeof (slot as ExistingSlotShape).start === "string" &&
            typeof (slot as ExistingSlotShape).end === "string",
        )
        .map((slot) => ({ slotId: slot.slotId, start: slot.start, end: slot.end, state: slot.state })),
    );
  }

  const exceptionsByDate = new Map<string, ScheduleExceptionDocument[]>();
  for (const exception of exceptions) {
    const list = exceptionsByDate.get(exception.localDate) ?? [];
    list.push(exception);
    exceptionsByDate.set(exception.localDate, list);
  }

  const recurringByWeekday = new Map<number, RecurringAvailabilityDocument[]>();
  for (const rule of recurring) {
    const list = recurringByWeekday.get(rule.weekday) ?? [];
    list.push(rule);
    recurringByWeekday.set(rule.weekday, list);
  }

  const days: GenerationDaySummary[] = [];
  const candidates: GeneratedSlotCandidate[] = [];

  for (const localDate of dates) {
    const summary: GenerationDaySummary = {
      localDate,
      toCreate: 0,
      skippedExisting: 0,
      skippedException: 0,
      skippedPast: 0,
    };

    if (localDate < todayDhaka) {
      days.push(summary);
      continue;
    }

    const weekday = weekdayOfLocalDate(localDate);
    const rules = (recurringByWeekday.get(weekday) ?? []).filter(
      (rule) =>
        rule.effectiveFrom <= localDate &&
        (!rule.effectiveTo || rule.effectiveTo >= localDate),
    );
    if (rules.length === 0) {
      days.push(summary);
      continue;
    }

    const dayExceptions = exceptionsByDate.get(localDate) ?? [];
    const existing = existingByDate.get(localDate) ?? [];
    // একই দিনে একাধিক rule/session থেকে তৈরি candidate-ও overlap যাচাইয়ে ধরি।
    const planned: ExistingSlotShape[] = [...existing];

    for (const rule of rules) {
      for (const session of rule.sessions ?? []) {
        const windows = buildSessionSlotWindows(session);
        for (const window of windows) {
          const startAt = dhakaDateTimeToUtc(localDate, window.start);
          const endAt = dhakaDateTimeToUtc(localDate, window.end);
          if (startAt.getTime() <= now.getTime()) {
            summary.skippedPast += 1;
            continue;
          }
          if (dayExceptions.some((exception) => exceptionBlocksSlot(exception, window))) {
            summary.skippedException += 1;
            continue;
          }
          if (overlapsExisting(planned, window.start, window.end)) {
            summary.skippedExisting += 1;
            continue;
          }
          planned.push({ start: window.start, end: window.end });
          summary.toCreate += 1;
          candidates.push({
            localDate,
            start: window.start,
            end: window.end,
            startAt,
            endAt,
            fee: session.fee ?? doctor.consultationFee,
            mode: session.mode,
            facilityId: session.facilityId ?? doctor.facilityId,
          });
        }
      }
    }

    days.push(summary);
  }

  return {
    from,
    to,
    totalToCreate: days.reduce((sum, day) => sum + day.toCreate, 0),
    totalSkippedExisting: days.reduce((sum, day) => sum + day.skippedExisting, 0),
    totalSkippedException: days.reduce((sum, day) => sum + day.skippedException, 0),
    totalSkippedPast: days.reduce((sum, day) => sum + day.skippedPast, 0),
    days,
    candidates,
  };
}

export interface GenerationApplyResult {
  created: number;
  skippedExisting: number;
  skippedException: number;
  skippedPast: number;
  days: GenerationDaySummary[];
}

/**
 * Plan থেকে slot তৈরি করি — idempotent।
 * প্রতিটি slot push-এ atomic `$not: {$elemMatch: overlap}` guard ব্যবহার করি,
 * তাই booked/held slot কখনো overwrite হয় না এবং duplicate তৈরি হয় না।
 */
export async function applyGenerationPlan(
  db: Db,
  doctor: GenerationDoctorContext,
  plan: GenerationPreview,
  now = new Date(),
): Promise<GenerationApplyResult> {
  await ensureScheduleIndexes(db);
  const schedules = db.collection(SCHEDULE_COLLECTION);

  const candidatesByDate = new Map<string, GeneratedSlotCandidate[]>();
  for (const candidate of plan.candidates) {
    const list = candidatesByDate.get(candidate.localDate) ?? [];
    list.push(candidate);
    candidatesByDate.set(candidate.localDate, list);
  }

  let created = 0;
  let skippedExisting = 0;

  for (const [localDate, dayCandidates] of candidatesByDate) {
    try {
      await schedules.updateOne(
        { doctorId: doctor._id, localDate },
        {
          $setOnInsert: {
            doctorId: doctor._id,
            doctorName: doctor.name,
            clinic: doctor.clinic,
            facilityId: doctor.facilityId,
            localDate,
            slots: [],
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      // Concurrent upsert duplicate key — বিদ্যমান document-এ পরের ধাপ চলবে।
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === 11000)) {
        throw error;
      }
    }

    for (const candidate of dayCandidates) {
      const newSlot = {
        slotId: crypto.randomUUID(),
        start: candidate.start,
        end: candidate.end,
        startAt: candidate.startAt,
        endAt: candidate.endAt,
        fee: candidate.fee,
        mode: candidate.mode,
        state: "available" as const,
        holdOwner: null,
        facilityId: candidate.facilityId,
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
                start: { $lt: candidate.end },
                end: { $gt: candidate.start },
              },
            },
          },
        },
        {
          $push: { slots: newSlot } as never,
          $set: { doctorName: doctor.name, clinic: doctor.clinic, updatedAt: now },
        },
      );

      if (pushResult.matchedCount === 1) created += 1;
      else skippedExisting += 1;
    }
  }

  return {
    created,
    skippedExisting: plan.totalSkippedExisting + skippedExisting,
    skippedException: plan.totalSkippedException,
    skippedPast: plan.totalSkippedPast,
    days: plan.days,
  };
}
