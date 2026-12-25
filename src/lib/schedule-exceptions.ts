import { ObjectId, type Db } from "mongodb";
import { z } from "zod";

import { isValidCalendarDate, timeToMinutes } from "./slots.js";

export const SCHEDULE_EXCEPTION_COLLECTION = "schedule_exceptions";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export type ScheduleExceptionType = "full_day" | "partial_day" | "custom_hours";

export interface ScheduleExceptionDocument {
  _id: ObjectId;
  doctorId: ObjectId;
  localDate: string;
  type: ScheduleExceptionType;
  start: string | null;
  end: string | null;
  reason: string;
  createdAt: Date;
  updatedAt: Date;
}

export const scheduleExceptionSchema = z
  .object({
    localDate: z.string().trim().refine(isValidCalendarDate, "Invalid localDate."),
    type: z.enum(["full_day", "partial_day", "custom_hours"]),
    start: z.string().trim().regex(TIME_RE, "Invalid start time.").nullable().optional(),
    end: z.string().trim().regex(TIME_RE, "Invalid end time.").nullable().optional(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.type === "full_day") {
      if (data.start || data.end) {
        ctx.addIssue({
          code: "custom",
          message: "Full-day leave cannot include start or end times.",
          path: ["type"],
        });
      }
      return;
    }
    if (!data.start || !data.end) {
      ctx.addIssue({
        code: "custom",
        message: "Start and end times are required for this exception type.",
        path: ["start"],
      });
      return;
    }
    if (timeToMinutes(data.end) <= timeToMinutes(data.start)) {
      ctx.addIssue({
        code: "custom",
        message: "End time must be after start time.",
        path: ["end"],
      });
    }
  });

export const scheduleExceptionUpdateSchema = scheduleExceptionSchema;

export type ScheduleExceptionInput = z.infer<typeof scheduleExceptionSchema>;

export function serializeScheduleException(doc: ScheduleExceptionDocument) {
  return {
    id: String(doc._id),
    doctorId: String(doc.doctorId),
    localDate: doc.localDate,
    type: doc.type,
    start: doc.start ?? null,
    end: doc.end ?? null,
    reason: doc.reason,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * একটি exception-এর সাথে একটি slot সময় ওভারল্যাপ করে কিনা।
 * - full_day: পুরো দিন ব্লক
 * - partial_day: start–end সময়ের মধ্যে থাকা slot ব্লক
 * - custom_hours: start–end এর বাইরে থাকা slot ব্লক (শুধু এই ঘরগুলোই খোলা)
 */
export function exceptionBlocksSlot(
  exception: Pick<ScheduleExceptionDocument, "type" | "start" | "end">,
  slot: { start: string; end: string },
): boolean {
  if (exception.type === "full_day") return true;
  if (!exception.start || !exception.end) return false;
  if (exception.type === "partial_day") {
    return slot.start < exception.end && slot.end > exception.start;
  }
  // custom_hours — অনুমোদিত ঘরের বাইরে থাকলে ব্লক।
  return slot.start < exception.start || slot.end > exception.end;
}

/**
 * নির্দিষ্ট দিনে একটি slot সময়কে ব্লক করে এমন exception খুঁজি।
 * Manual slot creation, slot edit ও booking — সবখানে একই নিয়ম প্রযোজ্য।
 */
export async function findBlockingException(
  db: Db,
  doctorId: ObjectId,
  localDate: string,
  slot: { start: string; end: string },
): Promise<ScheduleExceptionDocument | null> {
  await ensureScheduleExceptionIndexes(db);
  const exceptions = await db
    .collection<ScheduleExceptionDocument>(SCHEDULE_EXCEPTION_COLLECTION)
    .find({ doctorId, localDate })
    .toArray();
  return exceptions.find((exception) => exceptionBlocksSlot(exception, slot)) ?? null;
}

let exceptionIndexesPromise: Promise<void> | undefined;

export function ensureScheduleExceptionIndexes(db: Db): Promise<void> {
  exceptionIndexesPromise ??= Promise.all([
    db
      .collection(SCHEDULE_EXCEPTION_COLLECTION)
      .createIndex({ doctorId: 1, localDate: 1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      exceptionIndexesPromise = undefined;
      throw error;
    });

  return exceptionIndexesPromise;
}
