import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId, type Db, type Document, type MongoClient } from "mongodb";

import {
  APPOINTMENT_COLLECTION,
  MAX_APPOINTMENT_RESCHEDULES,
  RESCHEDULE_MIN_NOTICE_MS,
} from "../src/lib/appointments.js";
import { PAYMENT_COLLECTION } from "../src/lib/payments.js";
import { rescheduleAppointment } from "../src/lib/rescheduling.js";
import { SCHEDULE_COLLECTION } from "../src/lib/slots.js";

type TestRecord = Record<string, unknown>;

function clone<T>(value: T): T {
  if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Array.isArray(value)) return value.map(clone) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, clone(child)]),
    ) as T;
  }
  return value;
}

function pathValues(value: unknown, path: string): unknown[] {
  const [head, ...tail] = path.split(".");
  if (Array.isArray(value)) {
    return value.flatMap((item) => pathValues(item, path));
  }
  if (!head || typeof value !== "object" || value === null || !(head in value)) return [undefined];
  const next = (value as TestRecord)[head];
  return tail.length ? pathValues(next, tail.join(".")) : [next];
}

function equal(left: unknown, right: unknown): boolean {
  if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  return left === right;
}

function matches(document: TestRecord, filter: TestRecord): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return Array.isArray(condition) && condition.some((part) => matches(document, part as TestRecord));
    }

    const values = pathValues(document, key);
    if (typeof condition !== "object" || condition === null || condition instanceof Date || condition instanceof ObjectId || Array.isArray(condition)) {
      return values.some((value) => equal(value, condition));
    }

    const operators = condition as TestRecord;
    if ("$elemMatch" in operators) {
      return values.some((value) =>
        Array.isArray(value) &&
        value.some((entry) => matches(entry as TestRecord, operators.$elemMatch as TestRecord)),
      );
    }
    return values.some((actual) => {
      if ("$in" in operators) {
        return Array.isArray(operators.$in) && operators.$in.some((item) => equal(actual, item));
      }
      if ("$exists" in operators) {
        return operators.$exists === true ? actual !== undefined : actual === undefined;
      }
      if ("$ne" in operators) return !equal(actual, operators.$ne);
      if ("$lte" in operators) {
        const left = actual instanceof Date ? actual.getTime() : Number(actual);
        const right = operators.$lte instanceof Date ? operators.$lte.getTime() : Number(operators.$lte);
        return left <= right;
      }
      if ("$lt" in operators) {
        const left = actual instanceof Date ? actual.getTime() : Number(actual);
        const right = operators.$lt instanceof Date ? operators.$lt.getTime() : Number(operators.$lt);
        return left < right;
      }
      if ("$gte" in operators) {
        const left = actual instanceof Date ? actual.getTime() : Number(actual);
        const right = operators.$gte instanceof Date ? operators.$gte.getTime() : Number(operators.$gte);
        return left >= right;
      }
      if ("$gt" in operators) {
        const left = actual instanceof Date ? actual.getTime() : Number(actual);
        const right = operators.$gt instanceof Date ? operators.$gt.getTime() : Number(operators.$gt);
        return left > right;
      }
      return equal(actual, condition);
    });
  });
}

function setPath(document: TestRecord, path: string, value: unknown): void {
  const parts = path.split(".");
  let target = document;
  for (const part of parts.slice(0, -1)) {
    const child = target[part];
    if (typeof child !== "object" || child === null) target[part] = {};
    target = target[part] as TestRecord;
  }
  target[parts[parts.length - 1]!] = value;
}

function createFixture(now = new Date("2026-12-01T08:00:00.000Z")) {
  const patientId = new ObjectId();
  const secondPatientId = new ObjectId();
  const doctorId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointmentId = new ObjectId();
  const secondAppointmentId = new ObjectId();
  const oldStartAt = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const oldEndAt = new Date(oldStartAt.getTime() + 30 * 60 * 1000);
  const nextStartAt = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  const nextEndAt = new Date(nextStartAt.getTime() + 30 * 60 * 1000);
  const holdExpiresAt = new Date(now.getTime() + 5 * 60 * 1000);
  const makeAppointment = (
    _id: ObjectId,
    ownerId: ObjectId,
    slotId: string,
    status = "pending",
  ): Document => ({
    _id,
    bookingReference: `PRC-${_id.toHexString().slice(-8)}`,
    patientId: ownerId,
    doctorId,
    doctorUserId,
    slotId,
    localDate: "2026-12-01",
    start: "16:00",
    end: "16:30",
    startAt: oldStartAt,
    endAt: oldEndAt,
    fee: 1200,
    mode: "in_person",
    status,
    holdExpiresAt: status === "pending" ? holdExpiresAt : null,
    lifecycleVersion: 0,
    rescheduleCount: 0,
    rescheduleHistory: [],
  });
  const appointment = makeAppointment(appointmentId, patientId, "old-slot");
  const secondAppointment = makeAppointment(secondAppointmentId, secondPatientId, "old-slot-2");
  const makeSlot = (slotId: string, startAt: Date, endAt: Date, state: string, owner?: ObjectId) => ({
    slotId,
    start: "16:00",
    end: "16:30",
    startAt,
    endAt,
    state,
    mode: "in_person",
    fee: 1200,
    holdOwner: owner ?? null,
    expiresAt: state === "held" ? holdExpiresAt : null,
  });
  const appointments: Document[] = [appointment, secondAppointment];
  const schedules: Document[] = [{
    _id: new ObjectId(),
    doctorId,
    localDate: "2026-12-01",
    slots: [
      makeSlot("old-slot", oldStartAt, oldEndAt, "held", patientId),
      makeSlot("old-slot-2", oldStartAt, oldEndAt, "held", secondPatientId),
      makeSlot("next-slot", nextStartAt, nextEndAt, "available"),
    ],
  }];
  const payments: Document[] = [];
  const meetings: Document[] = [];
  const state = { appointments, schedules, payments, meetings };
  let transactionQueue = Promise.resolve();
  let failOldSlotRelease = false;

  function restoreRecords(target: Document[], snapshot: Document[]): void {
    for (let index = 0; index < snapshot.length; index += 1) {
      const current = target[index];
      const saved = snapshot[index];
      if (!current || !saved) continue;
      for (const key of Object.keys(current)) delete current[key];
      Object.assign(current, clone(saved));
    }
    target.length = snapshot.length;
  }

  function updateRecord(collectionName: string, filter: TestRecord, update: TestRecord) {
    const records = collectionName === APPOINTMENT_COLLECTION
      ? state.appointments
      : collectionName === SCHEDULE_COLLECTION
        ? state.schedules
        : collectionName === PAYMENT_COLLECTION
          ? state.payments
          : state.meetings;
    const record = records.find((item) => matches(item, filter));
    if (!record) return { matchedCount: 0, modifiedCount: 0 };
    if (collectionName === SCHEDULE_COLLECTION && filter.slots) {
      const elemMatch = (filter.slots as TestRecord).$elemMatch as TestRecord;
      const index = Array.isArray(record.slots)
        ? record.slots.findIndex((slot) => matches(slot as TestRecord, elemMatch))
        : -1;
      if (index < 0) return { matchedCount: 0, modifiedCount: 0 };
      if (failOldSlotRelease && elemMatch.slotId === "old-slot") {
        failOldSlotRelease = false;
        return { matchedCount: 0, modifiedCount: 0 };
      }
      for (const [path, value] of Object.entries((update.$set ?? {}) as TestRecord)) {
        const field = path.replace("slots.$.", "");
        (record.slots as TestRecord[])[index]![field] = value;
      }
    } else {
      for (const [path, value] of Object.entries((update.$set ?? {}) as TestRecord)) {
        setPath(record, path, value);
      }
      for (const [path, increment] of Object.entries((update.$inc ?? {}) as TestRecord)) {
        record[path] = Number(record[path] ?? 0) + Number(increment);
      }
      for (const [path, value] of Object.entries((update.$push ?? {}) as TestRecord)) {
        const current = Array.isArray(record[path]) ? record[path] as unknown[] : [];
        record[path] = [...current, value];
      }
    }
    return { matchedCount: 1, modifiedCount: 1 };
  }

  const db = {
    collection(name: string) {
      const records = name === APPOINTMENT_COLLECTION
        ? state.appointments
        : name === SCHEDULE_COLLECTION
          ? state.schedules
          : name === PAYMENT_COLLECTION
            ? state.payments
            : state.meetings;
      return {
        createIndex: async () => "test-index",
        findOne: async (filter: TestRecord) => records.find((item) => matches(item, filter)) ?? null,
        find: (filter: TestRecord) => ({
          toArray: async () => records.filter((item) => matches(item, filter)),
        }),
        updateOne: async (filter: TestRecord, update: TestRecord) =>
          updateRecord(name, filter, update),
        updateMany: async (filter: TestRecord, update: TestRecord) => {
          let modifiedCount = 0;
          for (const record of records.filter((item) => matches(item, filter))) {
            const result = updateRecord(name, { _id: record._id }, update);
            modifiedCount += result.modifiedCount;
          }
          return { matchedCount: modifiedCount, modifiedCount };
        },
      };
    },
  } as unknown as Db;
  const client = {
    startSession: () => ({
      withTransaction: async <T>(callback: () => Promise<T>) => {
        const previous = transactionQueue;
        let release!: () => void;
        transactionQueue = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        const before = clone(state);
        try {
          return await callback();
        } catch (error) {
          restoreRecords(state.appointments, before.appointments);
          restoreRecords(state.schedules, before.schedules);
          restoreRecords(state.payments, before.payments);
          restoreRecords(state.meetings, before.meetings);
          throw error;
        } finally {
          release();
        }
      },
      endSession: async () => {},
    }),
  } as unknown as MongoClient;

  return {
    client,
    db,
    now,
    patientId,
    secondPatientId,
    appointmentId,
    secondAppointmentId,
    appointment,
    secondAppointment,
    schedules,
    payments,
    meetings,
    failRelease() {
      failOldSlotRelease = true;
    },
  };
}

test("pending reschedule atomically transfers the slot and preserves hold and booking data", async () => {
  const fixture = createFixture();
  const originalHold = fixture.appointment.holdExpiresAt;
  const result = await rescheduleAppointment(
    fixture.client,
    fixture.db,
    fixture.patientId,
    fixture.appointmentId,
    "next-slot",
    fixture.now,
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.appointment.slotId, "next-slot");
  assert.equal(result.appointment.bookingReference, fixture.appointment.bookingReference);
  assert.equal(result.appointment.holdExpiresAt, originalHold);
  assert.equal(result.appointment.rescheduleCount, 1);
  assert.equal((result.appointment.rescheduleHistory as unknown[]).length, 1);
  const slots = fixture.schedules[0]!.slots as TestRecord[];
  assert.equal(slots.find((slot) => slot.slotId === "old-slot")?.state, "available");
  assert.equal(slots.find((slot) => slot.slotId === "next-slot")?.state, "held");
});

test("ownership, notice period, maximum count, in-flight payments and meetings fail closed", async () => {
  const fixture = createFixture();
  const wrongOwner = await rescheduleAppointment(
    fixture.client,
    fixture.db,
    fixture.secondPatientId,
    fixture.appointmentId,
    "next-slot",
    fixture.now,
  );
  assert.deepEqual(wrongOwner, { ok: false, reason: "not_found" });

  fixture.appointment.status = "completed";
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "invalid_status" },
  );
  fixture.appointment.status = "pending";

  fixture.appointment.startAt = new Date(fixture.now.getTime() + RESCHEDULE_MIN_NOTICE_MS - 1);
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "too_soon" },
  );

  fixture.appointment.startAt = new Date(fixture.now.getTime() + RESCHEDULE_MIN_NOTICE_MS + 1);
  fixture.appointment.rescheduleCount = MAX_APPOINTMENT_RESCHEDULES;
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "reschedule_limit" },
  );

  fixture.appointment.startAt = new Date(fixture.now.getTime() + 8 * 60 * 60 * 1000);
  fixture.appointment.rescheduleCount = 0;
  fixture.appointment.holdExpiresAt = new Date(fixture.now.getTime() - 1);
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "hold_expired" },
  );
  fixture.appointment.holdExpiresAt = new Date(fixture.now.getTime() + 5 * 60 * 1000);

  fixture.payments.push({ appointmentId: fixture.appointmentId, patientId: fixture.patientId, paymentStatus: "initiated" });
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "payment_in_progress" },
  );

  fixture.payments.length = 0;
  fixture.appointment.mode = "online";
  fixture.meetings.push({ appointmentId: fixture.appointmentId, state: "provisioning" });
  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "meeting_exists" },
  );
});

test("confirmed reschedule requires matching verified payment and preserves it", async () => {
  const fixture = createFixture();
  fixture.appointment.status = "confirmed";
  fixture.appointment.holdExpiresAt = null;
  const oldSlot = (fixture.schedules[0]!.slots as TestRecord[]).find((slot) => slot.slotId === "old-slot")!;
  oldSlot.state = "booked";
  oldSlot.holdOwner = null;
  oldSlot.expiresAt = null;

  assert.deepEqual(
    await rescheduleAppointment(fixture.client, fixture.db, fixture.patientId, fixture.appointmentId, "next-slot", fixture.now),
    { ok: false, reason: "payment_required" },
  );

  fixture.payments.push({
    appointmentId: fixture.appointmentId,
    patientId: fixture.patientId,
    doctorId: fixture.appointment.doctorId,
    paymentStatus: "paid",
    amount: fixture.appointment.fee,
    currency: "BDT",
    validatedAt: fixture.now,
    reconciliationRequired: false,
  });
  const result = await rescheduleAppointment(
    fixture.client,
    fixture.db,
    fixture.patientId,
    fixture.appointmentId,
    "next-slot",
    fixture.now,
  );
  assert.equal(result.ok, true);
  assert.equal(fixture.payments[0]?.paymentStatus, "paid");
  assert.equal((fixture.schedules[0]!.slots as TestRecord[]).find((slot) => slot.slotId === "next-slot")?.state, "booked");
});

test("slot release failure rolls back reservation and concurrent requests cannot claim one slot", async () => {
  const rollbackFixture = createFixture();
  rollbackFixture.failRelease();
  assert.deepEqual(
    await rescheduleAppointment(
      rollbackFixture.client,
      rollbackFixture.db,
      rollbackFixture.patientId,
      rollbackFixture.appointmentId,
      "next-slot",
      rollbackFixture.now,
    ),
    { ok: false, reason: "slot_conflict" },
  );
  assert.equal(rollbackFixture.appointment.slotId, "old-slot");
  assert.equal((rollbackFixture.schedules[0]!.slots as TestRecord[]).find((slot) => slot.slotId === "next-slot")?.state, "available");

  const concurrentFixture = createFixture();
  const [first, second] = await Promise.all([
    rescheduleAppointment(
      concurrentFixture.client,
      concurrentFixture.db,
      concurrentFixture.patientId,
      concurrentFixture.appointmentId,
      "next-slot",
      concurrentFixture.now,
    ),
    rescheduleAppointment(
      concurrentFixture.client,
      concurrentFixture.db,
      concurrentFixture.secondPatientId,
      concurrentFixture.secondAppointmentId,
      "next-slot",
      concurrentFixture.now,
    ),
  ]);
  assert.equal([first, second].filter((result) => result.ok).length, 1);
  assert.equal((concurrentFixture.schedules[0]!.slots as TestRecord[]).find((slot) => slot.slotId === "next-slot")?.state, "held");
});
