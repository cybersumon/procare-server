import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  createSlotSchema,
  dhakaDateTimeToUtc,
  extractPublicAvailableSlots,
  hasTimeOverlap,
  isValidCalendarDate,
  slotDateQuerySchema,
  updateSlotSchema,
} from "../src/lib/slots.js";

test("slot date, Dhaka timezone, and overlap helpers", () => {
  assert.equal(isValidCalendarDate("2026-12-22"), true);
  assert.equal(isValidCalendarDate("2026-02-30"), false);
  assert.equal(isValidCalendarDate("2026-13-01"), false);

  const utc = dhakaDateTimeToUtc("2026-12-22", "10:00");
  assert.equal(utc.toISOString(), "2026-12-22T04:00:00.000Z");

  const existing = [{ slotId: "s1", start: "10:00", end: "10:30" }];
  assert.equal(hasTimeOverlap(existing, "10:15", "10:45"), true);
  assert.equal(hasTimeOverlap(existing, "10:00", "10:30"), true);
  assert.equal(hasTimeOverlap(existing, "10:30", "11:00"), false);
  assert.equal(hasTimeOverlap(existing, "10:15", "10:45", "s1"), false);
});

test("slot schemas enforce valid ranges, durations, and strict fields", () => {
  assert.equal(
    createSlotSchema.safeParse({
      localDate: "2026-12-25",
      start: "10:00",
      end: "10:30",
      fee: 1000,
      mode: "online",
    }).success,
    true,
  );
  assert.equal(
    createSlotSchema.safeParse({
      localDate: "2026-02-30",
      start: "10:00",
      end: "10:30",
      mode: "online",
    }).success,
    false,
  );
  assert.equal(
    createSlotSchema.safeParse({
      localDate: "2026-12-25",
      start: "11:00",
      end: "10:00",
      mode: "online",
    }).success,
    false,
  );
  assert.equal(
    createSlotSchema.safeParse({
      localDate: "2026-12-25",
      start: "10:00",
      end: "10:05",
      mode: "online",
    }).success,
    false,
  );
  assert.equal(
    createSlotSchema.safeParse({
      localDate: "2026-12-25",
      start: "10:00",
      end: "10:30",
      mode: "online",
      state: "booked",
    }).success,
    false,
  );

  assert.equal(updateSlotSchema.safeParse({}).success, false);
  assert.equal(updateSlotSchema.safeParse({ fee: 1200 }).success, true);
  assert.equal(slotDateQuerySchema.safeParse({ from: "2026-12-26", to: "2026-12-25" }).success, false);
});

test("public slot extraction excludes unavailable, booked, expired and malformed slots", () => {
  const now = new Date("2026-12-26T00:00:00.000Z");
  const future = "2026-12-27T04:00:00.000Z";
  const futureEnd = "2026-12-27T04:30:00.000Z";

  const base = {
    slotId: "s",
    start: "10:00",
    end: "10:30",
    startAt: future,
    endAt: futureEnd,
    fee: 1000,
    mode: "online",
    state: "available",
  };

  const schedule = {
    localDate: "2026-12-27",
    facilityId: "fac-1",
    slots: [
      // বুকযোগ্য — থাকবে।
      { ...base, slotId: "available" },
      // booked — বাদ।
      { ...base, slotId: "booked", state: "booked" },
      // blocked — বাদ।
      { ...base, slotId: "blocked", state: "blocked" },
      // এখনো মেয়াদ শেষ হয়নি এমন hold — বাদ।
      {
        ...base,
        slotId: "held-active",
        state: "held",
        expiresAt: "2026-12-26T00:05:00.000Z",
      },
      // মেয়াদোত্তীর্ণ hold — আবার available।
      {
        ...base,
        slotId: "held-expired",
        state: "held",
        expiresAt: "2026-12-25T23:55:00.000Z",
      },
      // অতীতের slot — বাদ।
      {
        ...base,
        slotId: "past",
        startAt: "2026-12-25T04:00:00.000Z",
        endAt: "2026-12-25T04:30:00.000Z",
      },
      // malformed — mode ভুল।
      { ...base, slotId: "bad-mode", mode: "telepathy" },
      // malformed — fee নেই।
      { ...base, slotId: "no-fee", fee: undefined },
      // malformed — end <= start।
      { ...base, slotId: "bad-range", endAt: future },
    ],
  };

  const result = extractPublicAvailableSlots(schedule, now);
  assert.deepEqual(
    result.map((slot) => slot.slotId),
    ["available", "held-expired"],
  );
  // schedule-এর facilityId slot-এ না থাকলে inherit হয়।
  assert.equal(result[0]?.facilityId, "fac-1");
  assert.equal(result[0]?.state, "available");
});

test("public slot extraction keeps both consultation modes distinct on the same date", () => {
  const now = new Date("2026-12-26T00:00:00.000Z");
  const schedule = {
    localDate: "2026-12-27",
    facilityId: null,
    slots: [
      {
        slotId: "online-1",
        start: "10:00",
        end: "10:30",
        startAt: "2026-12-27T04:00:00.000Z",
        endAt: "2026-12-27T04:30:00.000Z",
        fee: 1200,
        mode: "online",
        state: "available",
      },
      {
        slotId: "inperson-1",
        start: "11:00",
        end: "11:30",
        startAt: "2026-12-27T05:00:00.000Z",
        endAt: "2026-12-27T05:30:00.000Z",
        fee: 1500,
        mode: "in_person",
        state: "available",
      },
    ],
  };

  const result = extractPublicAvailableSlots(schedule, now);
  assert.equal(result.length, 2);
  assert.deepEqual(
    result.map((slot) => slot.mode),
    ["online", "in_person"],
  );
  // Fee আলাদা — server-validated, অনুমান নয়।
  assert.deepEqual(
    result.map((slot) => slot.fee),
    [1200, 1500],
  );
});

test("all /api/slots routes require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/slots/me", "GET"],
    ["/api/slots", "POST"],
    ["/api/slots/slot-1", "PATCH"],
    ["/api/slots/slot-1", "DELETE"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
  }
});
