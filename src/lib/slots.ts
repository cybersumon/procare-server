import { ObjectId, type Db } from "mongodb";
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

export interface PublicAvailableSlot {
  slotId: string;
  localDate: string;
  start: string;
  end: string;
  startAt: Date;
  endAt: Date;
  fee: number;
  mode: SlotMode;
  state: "available";
  facilityId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * একটি schedule document-এর `slots` array থেকে শুধু বুকযোগ্য slot বের করি।
 * বাদ পড়ে: malformed slot, অতীতের slot, `booked`/`blocked` slot, এবং
 * এখনো মেয়াদ শেষ হয়নি এমন `held` slot। মেয়াদোত্তীর্ণ `held` slot আবার available।
 * Pure function — DB ছাড়াই unit test করা যায়।
 */
export function extractPublicAvailableSlots(
  schedule: Record<string, unknown>,
  now = new Date(),
): PublicAvailableSlot[] {
  const scheduleDate = String(schedule.localDate ?? "");
  const slots = Array.isArray(schedule.slots) ? schedule.slots : [];

  return slots.flatMap((candidate): PublicAvailableSlot[] => {
    if (!isRecord(candidate)) return [];
    const slot = candidate;
    if (
      typeof slot.slotId !== "string" ||
      typeof slot.start !== "string" ||
      typeof slot.end !== "string" ||
      typeof slot.fee !== "number" ||
      !Number.isFinite(slot.fee) ||
      (slot.mode !== "online" && slot.mode !== "in_person")
    ) {
      return [];
    }

    const startAt = slot.startAt instanceof Date ? slot.startAt : new Date(String(slot.startAt));
    const endAt = slot.endAt instanceof Date ? slot.endAt : new Date(String(slot.endAt));
    if (
      Number.isNaN(startAt.getTime()) ||
      Number.isNaN(endAt.getTime()) ||
      startAt.getTime() <= now.getTime() ||
      endAt.getTime() <= startAt.getTime()
    ) {
      return [];
    }

    const isAvailable = slot.state === "available";
    const isExpiredHold = slot.state === "held" && slot.expiresAt !== undefined;
    const expiresAt = isExpiredHold
      ? slot.expiresAt instanceof Date
        ? slot.expiresAt
        : new Date(String(slot.expiresAt))
      : undefined;
    if (
      !isAvailable &&
      (!isExpiredHold || !expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() > now.getTime())
    ) {
      return [];
    }

    // Slot-এ facilityId থাকলে সেটি, নাহলে schedule-এর facilityId (পুরোনো record-এ null)।
    const facilityId =
      typeof slot.facilityId === "string"
        ? slot.facilityId
        : typeof schedule.facilityId === "string"
          ? schedule.facilityId
          : null;

    return [{
      slotId: slot.slotId,
      localDate: scheduleDate,
      start: slot.start,
      end: slot.end,
      startAt,
      endAt,
      fee: slot.fee,
      mode: slot.mode,
      state: "available",
      facilityId,
    }];
  });
}

export async function listPublicAvailableSlots(
  db: Db,
  doctorId: ObjectId,
  query: Pick<z.infer<typeof slotDateQuerySchema>, "localDate" | "from" | "to"> = {},
  now = new Date(),
): Promise<PublicAvailableSlot[]> {
  await ensureScheduleIndexes(db);

  const todayDhaka = getTodayDhakaDate(now);
  const scheduleFilter: Record<string, unknown> = {
    doctorId,
    localDate: { $gte: todayDhaka },
  };

  if (query.localDate) {
    scheduleFilter.localDate = query.localDate;
  } else if (query.from || query.to) {
    const range: Record<string, string> = { $gte: todayDhaka };
    if (query.from && query.from > todayDhaka) range.$gte = query.from;
    if (query.to) range.$lte = query.to;
    scheduleFilter.localDate = range;
  }

  const schedules = await db
    .collection(SCHEDULE_COLLECTION)
    .find(scheduleFilter)
    .sort({ localDate: 1 })
    .toArray();

  return schedules.flatMap((schedule) => extractPublicAvailableSlots(schedule, now));
}
