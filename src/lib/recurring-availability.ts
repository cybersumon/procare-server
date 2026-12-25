import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { isValidCalendarDate, timeToMinutes } from "./slots.js";

export const RECURRING_AVAILABILITY_COLLECTION = "recurring_availability";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MIN_SLOT_DURATION = 10;
const MAX_SLOT_DURATION = 240;
const MAX_BUFFER_MINUTES = 60;
const MAX_SESSIONS_PER_WEEKDAY = 10;

/** সপ্তাহের দিন — 0 = রবিবার … 6 = শনিবার (JS Date.getUTCDay এর সাথে মিলে)। */
export const WEEKDAY_LABELS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export type RecurringSessionMode = "online" | "in_person";

export interface RecurringSession {
  sessionId: string;
  start: string;
  end: string;
  slotDurationMinutes: number;
  bufferMinutes: number;
  mode: RecurringSessionMode;
  facilityId: ObjectId | null;
  fee: number | null;
}

export interface RecurringAvailabilityDocument {
  _id: ObjectId;
  doctorId: ObjectId;
  doctorName: string;
  clinic: string;
  weekday: number;
  sessions: RecurringSession[];
  effectiveFrom: string;
  effectiveTo: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const sessionSchema = z
  .object({
    start: z.string().trim().regex(TIME_RE, "Invalid session start time."),
    end: z.string().trim().regex(TIME_RE, "Invalid session end time."),
    slotDurationMinutes: z.coerce
      .number()
      .int()
      .min(MIN_SLOT_DURATION)
      .max(MAX_SLOT_DURATION),
    bufferMinutes: z.coerce.number().int().min(0).max(MAX_BUFFER_MINUTES).default(0),
    mode: z.enum(["online", "in_person"]),
    facilityId: z
      .string()
      .trim()
      .refine(ObjectId.isValid, "Invalid facilityId.")
      .nullable()
      .optional(),
    fee: z.coerce.number().int().min(100).max(100_000).nullable().optional(),
  })
  .strict()
  .refine((data) => timeToMinutes(data.end) > timeToMinutes(data.start), {
    message: "Session end time must be after start time.",
    path: ["end"],
  })
  .refine(
    (data) =>
      timeToMinutes(data.end) - timeToMinutes(data.start) >= data.slotDurationMinutes,
    { message: "Session window is shorter than the slot duration.", path: ["slotDurationMinutes"] },
  );

/** একই weekday-এর session গুলো সময় অনুযায়ী ওভারল্যাপমুক্ত হতে হবে (facility যাই হোক)। */
function sessionsOverlap(
  sessions: Array<{ start: string; end: string }>,
): boolean {
  const sorted = [...sessions].sort((a, b) => a.start.localeCompare(b.start));
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index].start < sorted[index - 1].end) return true;
  }
  return false;
}

export const recurringAvailabilitySchema = z
  .object({
    weekday: z.coerce.number().int().min(0).max(6),
    sessions: z.array(sessionSchema).min(1).max(MAX_SESSIONS_PER_WEEKDAY),
    effectiveFrom: z.string().trim().refine(isValidCalendarDate, "Invalid effectiveFrom date."),
    effectiveTo: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid effectiveTo date.")
      .nullable()
      .optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .refine((data) => !data.effectiveTo || data.effectiveTo >= data.effectiveFrom, {
    message: "effectiveTo cannot be before effectiveFrom.",
    path: ["effectiveTo"],
  })
  .refine((data) => !sessionsOverlap(data.sessions), {
    message: "Sessions on the same weekday cannot overlap.",
    path: ["sessions"],
  });

export const recurringAvailabilityUpdateSchema = recurringAvailabilitySchema;

export type RecurringAvailabilityInput = z.infer<typeof recurringAvailabilitySchema>;

/** একটি session window থেকে duration + buffer অনুযায়ী slot সময় বের করি। */
export function buildSessionSlotWindows(session: {
  start: string;
  end: string;
  slotDurationMinutes: number;
  bufferMinutes: number;
}): Array<{ start: string; end: string }> {
  const sessionStart = timeToMinutes(session.start);
  const sessionEnd = timeToMinutes(session.end);
  const step = session.slotDurationMinutes + session.bufferMinutes;
  if (step <= 0) return [];

  const windows: Array<{ start: string; end: string }> = [];
  for (let cursor = sessionStart; cursor + session.slotDurationMinutes <= sessionEnd; cursor += step) {
    windows.push({
      start: minutesToClock(cursor),
      end: minutesToClock(cursor + session.slotDurationMinutes),
    });
  }
  return windows;
}

function minutesToClock(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** localDate (YYYY-MM-DD) এর weekday — 0 = রবিবার। */
export function weekdayOfLocalDate(localDate: string): number {
  const [year, month, day] = localDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function serializeRecurringAvailability(doc: RecurringAvailabilityDocument) {
  return {
    id: String(doc._id),
    doctorId: String(doc.doctorId),
    doctorName: doc.doctorName,
    clinic: doc.clinic,
    weekday: doc.weekday,
    sessions: (doc.sessions ?? []).map((session) => ({
      sessionId: session.sessionId,
      start: session.start,
      end: session.end,
      slotDurationMinutes: session.slotDurationMinutes,
      bufferMinutes: session.bufferMinutes,
      mode: session.mode,
      facilityId: session.facilityId ? String(session.facilityId) : null,
      fee: session.fee ?? null,
    })),
    effectiveFrom: doc.effectiveFrom,
    effectiveTo: doc.effectiveTo ?? null,
    active: doc.active !== false,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

let recurringIndexesPromise: Promise<void> | undefined;

export function ensureRecurringAvailabilityIndexes(db: Db): Promise<void> {
  recurringIndexesPromise ??= Promise.all([
    db
      .collection(RECURRING_AVAILABILITY_COLLECTION)
      .createIndex({ doctorId: 1, weekday: 1 }, { unique: true }),
    db
      .collection(RECURRING_AVAILABILITY_COLLECTION)
      .createIndex({ doctorId: 1, active: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      recurringIndexesPromise = undefined;
      throw error;
    });

  return recurringIndexesPromise;
}
