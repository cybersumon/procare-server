import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import { createAppointmentSchema } from "../src/lib/appointments.js";
import {
  buildSessionSlotWindows,
  recurringAvailabilitySchema,
  weekdayOfLocalDate,
} from "../src/lib/recurring-availability.js";
import {
  exceptionBlocksSlot,
  scheduleExceptionSchema,
} from "../src/lib/schedule-exceptions.js";
import {
  MAX_GENERATION_RANGE_DAYS,
  enumerateDateRange,
  rangeDayCount,
} from "../src/lib/slot-generation.js";

test("recurring availability schema validates weekday, sessions, and effective dates", () => {
  const valid = recurringAvailabilitySchema.safeParse({
    weekday: 1,
    sessions: [
      { start: "09:00", end: "12:00", slotDurationMinutes: 30, bufferMinutes: 0, mode: "in_person" },
      { start: "17:00", end: "20:00", slotDurationMinutes: 20, bufferMinutes: 5, mode: "online" },
    ],
    effectiveFrom: "2026-12-01",
  });
  assert.equal(valid.success, true);

  // weekday সীমার বাইরে
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 7,
      sessions: [{ start: "09:00", end: "10:00", slotDurationMinutes: 30, mode: "online" }],
      effectiveFrom: "2026-12-01",
    }).success,
    false,
  );

  // খালি sessions
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [],
      effectiveFrom: "2026-12-01",
    }).success,
    false,
  );

  // end <= start
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [{ start: "12:00", end: "09:00", slotDurationMinutes: 30, mode: "online" }],
      effectiveFrom: "2026-12-01",
    }).success,
    false,
  );

  // window ছোট than slot duration
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [{ start: "09:00", end: "09:20", slotDurationMinutes: 30, mode: "online" }],
      effectiveFrom: "2026-12-01",
    }).success,
    false,
  );

  // একই weekday-তে ওভারল্যাপিং session
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [
        { start: "09:00", end: "12:00", slotDurationMinutes: 30, mode: "in_person" },
        { start: "11:30", end: "13:00", slotDurationMinutes: 30, mode: "online" },
      ],
      effectiveFrom: "2026-12-01",
    }).success,
    false,
  );

  // effectiveTo < effectiveFrom
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [{ start: "09:00", end: "10:00", slotDurationMinutes: 30, mode: "online" }],
      effectiveFrom: "2026-12-10",
      effectiveTo: "2026-12-01",
    }).success,
    false,
  );

  // অজানা field (strict)
  assert.equal(
    recurringAvailabilitySchema.safeParse({
      weekday: 1,
      sessions: [{ start: "09:00", end: "10:00", slotDurationMinutes: 30, mode: "online" }],
      effectiveFrom: "2026-12-01",
      doctorId: "hack",
    }).success,
    false,
  );
});

test("session slot windows respect duration and buffer", () => {
  const windows = buildSessionSlotWindows({
    start: "09:00",
    end: "10:00",
    slotDurationMinutes: 20,
    bufferMinutes: 5,
  });
  assert.deepEqual(windows, [
    { start: "09:00", end: "09:20" },
    { start: "09:25", end: "09:45" },
  ]);

  // buffer 0 হলে নিরবচ্ছিন্ন
  const noBuffer = buildSessionSlotWindows({
    start: "09:00",
    end: "09:40",
    slotDurationMinutes: 20,
    bufferMinutes: 0,
  });
  assert.deepEqual(noBuffer, [
    { start: "09:00", end: "09:20" },
    { start: "09:20", end: "09:40" },
  ]);
});

test("weekdayOfLocalDate maps dates to JS weekday", () => {
  // 2026-12-25 = Friday (5)
  assert.equal(weekdayOfLocalDate("2026-12-25"), 5);
  // 2026-12-27 = Sunday (0)
  assert.equal(weekdayOfLocalDate("2026-12-27"), 0);
});

test("schedule exception schema validates type-specific time rules", () => {
  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "full_day",
      reason: "Annual leave",
    }).success,
    true,
  );

  // full_day-এ সময় থাকা যাবে না
  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "full_day",
      start: "09:00",
      end: "10:00",
      reason: "Annual leave",
    }).success,
    false,
  );

  // partial_day-এ সময় লাগবে
  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "partial_day",
      reason: "Conference",
    }).success,
    false,
  );

  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "partial_day",
      start: "14:00",
      end: "16:00",
      reason: "Conference",
    }).success,
    true,
  );

  // end <= start
  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "custom_hours",
      start: "16:00",
      end: "14:00",
      reason: "Short day",
    }).success,
    false,
  );

  // reason খুব ছোট
  assert.equal(
    scheduleExceptionSchema.safeParse({
      localDate: "2026-12-25",
      type: "full_day",
      reason: "x",
    }).success,
    false,
  );
});

test("exceptionBlocksSlot handles full-day, partial-day, and custom hours", () => {
  const slot = { start: "10:00", end: "10:30" };

  assert.equal(exceptionBlocksSlot({ type: "full_day", start: null, end: null }, slot), true);

  // partial_day 10:15–11:00 => 10:00–10:30 ওভারল্যাপ করে
  assert.equal(
    exceptionBlocksSlot({ type: "partial_day", start: "10:15", end: "11:00" }, slot),
    true,
  );
  // partial_day 11:00–12:00 => ওভারল্যাপ করে না
  assert.equal(
    exceptionBlocksSlot({ type: "partial_day", start: "11:00", end: "12:00" }, slot),
    false,
  );

  // custom_hours 09:00–11:00 => slot ভিতরে, ব্লক নয়
  assert.equal(
    exceptionBlocksSlot({ type: "custom_hours", start: "09:00", end: "11:00" }, slot),
    false,
  );
  // custom_hours 10:15–12:00 => slot শুরু অনুমোদিত ঘরের আগে, ব্লক
  assert.equal(
    exceptionBlocksSlot({ type: "custom_hours", start: "10:15", end: "12:00" }, slot),
    true,
  );
});

test("generation date range enumeration and bounds", () => {
  const dates = enumerateDateRange("2026-12-25", "2026-12-28");
  assert.deepEqual(dates, ["2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]);
  assert.equal(rangeDayCount("2026-12-25", "2026-12-25"), 1);
  assert.equal(rangeDayCount("2026-12-01", "2026-12-31"), 31);
  assert.equal(MAX_GENERATION_RANGE_DAYS, 60);
});

test("createAppointmentSchema accepts optional followUpOf and rejects invalid values", () => {
  const base = {
    doctorId: "507f1f77bcf86cd799439011",
    slotId: "slot-1",
    reason: "Follow-up visit",
  };
  assert.equal(createAppointmentSchema.safeParse(base).success, true);
  assert.equal(
    createAppointmentSchema.safeParse({
      ...base,
      followUpOf: "507f1f77bcf86cd799439012",
    }).success,
    true,
  );
  assert.equal(
    createAppointmentSchema.safeParse({ ...base, followUpOf: "not-an-id" }).success,
    false,
  );
});

test("all /api/scheduling routes require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/scheduling/recurring", "GET"],
    ["/api/scheduling/recurring", "POST"],
    ["/api/scheduling/recurring/507f1f77bcf86cd799439011", "PATCH"],
    ["/api/scheduling/recurring/507f1f77bcf86cd799439011", "DELETE"],
    ["/api/scheduling/generate/preview", "POST"],
    ["/api/scheduling/generate", "POST"],
    ["/api/scheduling/exceptions", "GET"],
    ["/api/scheduling/exceptions", "POST"],
    ["/api/scheduling/exceptions/507f1f77bcf86cd799439011", "PATCH"],
    ["/api/scheduling/exceptions/507f1f77bcf86cd799439011", "DELETE"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
  }
});
