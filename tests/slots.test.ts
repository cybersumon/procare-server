import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  createSlotSchema,
  dhakaDateTimeToUtc,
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
