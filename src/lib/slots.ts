import type { Db } from "mongodb";
import { z } from "zod";

export const SCHEDULE_COLLECTION = "schedules";

export type SlotMode = "online" | "in_person";
export type SlotState = "available" | "held" | "booked";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MIN_DURATION_MINUTES = 10;
const MAX_DURATION_MINUTES = 480;

export function isValidCalendarDate(localDate: string): boolean {
  if (!DATE_RE.test(localDate)) return false;
  const [y, m, d] = localDate.split("-").map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

export function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

// Asia/Dhaka (UTC+06:00) স্থানীয় তারিখ ও সময়কে UTC Date-এ রূপান্তর করি।
export function dhakaDateTimeToUtc(localDate: string, time: string): Date {
  return new Date(`${localDate}T${time}:00.000+06:00`);
}

export function getTodayDhakaDate(now = new Date()): string {
  const dhakaMs = now.getTime() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
}

export function hasTimeOverlap(
  existing: Array<{ slotId?: string; start: string; end: string }>,
  start: string,
  end: string,
  excludeSlotId?: string,
): boolean {
  return existing.some(
    (slot) =>
      slot.slotId !== excludeSlotId &&
      slot.start < end &&
      slot.end > start,
  );
}

export const createSlotSchema = z
  .object({
    localDate: z.string().trim().refine(isValidCalendarDate, "Invalid localDate."),
    start: z.string().trim().regex(TIME_RE, "Invalid start time."),
    end: z.string().trim().regex(TIME_RE, "Invalid end time."),
    fee: z.coerce.number().int().min(100).max(100_000).optional(),
    mode: z.enum(["online", "in_person"]),
  })
  .strict()
  .refine(
    (data) => {
      const duration = timeToMinutes(data.end) - timeToMinutes(data.start);
      return duration >= MIN_DURATION_MINUTES && duration <= MAX_DURATION_MINUTES;
    },
    { message: "Slot duration must be between 10 minutes and 8 hours.", path: ["end"] },
  );

export const updateSlotSchema = z
  .object({
    localDate: z.string().trim().refine(isValidCalendarDate, "Invalid localDate.").optional(),
    start: z.string().trim().regex(TIME_RE, "Invalid start time.").optional(),
    end: z.string().trim().regex(TIME_RE, "Invalid end time.").optional(),
    fee: z.coerce.number().int().min(100).max(100_000).optional(),
    mode: z.enum(["online", "in_person"]).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one slot field is required.",
  });

export const slotDateQuerySchema = z
  .object({
    localDate: z.string().trim().refine(isValidCalendarDate, "Invalid localDate.").optional(),
    from: z.string().trim().refine(isValidCalendarDate, "Invalid from date.").optional(),
    to: z.string().trim().refine(isValidCalendarDate, "Invalid to date.").optional(),
  })
  .refine(
    (data) => !data.from || !data.to || data.from <= data.to,
    { message: "from date cannot be after to date.", path: ["from"] },
  );

let scheduleIndexesPromise: Promise<void> | undefined;

export function ensureScheduleIndexes(db: Db): Promise<void> {
  scheduleIndexesPromise ??= Promise.all([
    db.collection(SCHEDULE_COLLECTION).createIndex({ doctorId: 1, localDate: 1 }, { unique: true }),
    db.collection(SCHEDULE_COLLECTION).createIndex({ "slots.slotId": 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      scheduleIndexesPromise = undefined;
      throw error;
    });

  return scheduleIndexesPromise;
}
