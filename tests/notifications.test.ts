import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId, type Db, type Document } from "mongodb";

import app from "../src/index.js";
import {
  appointmentBookedEvents,
  appointmentCancelledEvents,
  appointmentReminderEvent,
  appointmentRescheduledEvents,
  clearNotifications,
  consultationCompletedEvent,
  consultationStartedEvent,
  countUnreadNotifications,
  createNotification,
  deleteNotification,
  followUpReminderEvent,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  newReviewEvent,
  notificationEventSchema,
  notificationListQuerySchema,
  paymentConfirmedEvents,
  persistNotificationsSafely,
  prescriptionAvailableEvent,
  type NotificationDocument,
} from "../src/lib/notifications.js";
import { runReminderCycle } from "../src/lib/reminder-scheduler.js";

test("reschedule notifications use a unique event key for each successful version", () => {
  const appointmentId = new ObjectId();
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const firstVersion = appointmentRescheduledEvents({
    appointmentId,
    patientId,
    doctorUserId,
    rescheduleCount: 1,
  });
  const secondVersion = appointmentRescheduledEvents({
    appointmentId,
    patientId,
    doctorUserId,
    rescheduleCount: 2,
  });

  assert.equal(firstVersion.length, 2);
  assert.equal(new Set(firstVersion.map((event) => event.eventKey)).size, 2);
  assert.equal(
    firstVersion.some((event) => secondVersion.some((next) => next.eventKey === event.eventKey)),
    false,
  );
});

function createMemoryDb(): { db: Db; documents: NotificationDocument[] } {
  const documents: NotificationDocument[] = [];

  const matches = (document: Document, filter: Document): boolean =>
    Object.entries(filter).every(([key, value]) => {
      const current = document[key];
      if (value === null) return current === null || current === undefined;
      if (current instanceof ObjectId && value instanceof ObjectId) {
        return current.equals(value);
      }
      return current === value;
    });

  const collection = {
    createIndex: async () => "notification-index",
    updateOne: async (filter: Document, update: Document) => {
      const existing = documents.find((document) => matches(document, filter));
      if (existing) {
        const fields = update.$set as Document | undefined;
        if (fields) Object.assign(existing, fields);
        return { matchedCount: 1, modifiedCount: fields ? 1 : 0, upsertedCount: 0 };
      }
      const fields = update.$setOnInsert as NotificationDocument | undefined;
      if (!fields) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      documents.push(fields);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
    updateMany: async (filter: Document, update: Document) => {
      const fields = update.$set as Document;
      let modifiedCount = 0;
      for (const document of documents) {
        if (!matches(document, filter)) continue;
        Object.assign(document, fields);
        modifiedCount += 1;
      }
      return { matchedCount: modifiedCount, modifiedCount };
    },
    findOne: async (filter: Document) => {
      const found = documents.find((document) => matches(document, filter));
      return found ? { ...found } : null;
    },
    find: (filter: Document) => {
      let sortOrder: Document = {};
      let offset = 0;
      let pageSize = documents.length;
      const cursor = {
        sort(order: Document) {
          sortOrder = order;
          return cursor;
        },
        skip(value: number) {
          offset = value;
          return cursor;
        },
        limit(value: number) {
          pageSize = value;
          return cursor;
        },
        async toArray() {
          const result = documents.filter((document) => matches(document, filter));
          result.sort((first, second) => {
            const dateOrder =
              (second.createdAt?.getTime() ?? 0) - (first.createdAt?.getTime() ?? 0);
            if (dateOrder !== 0) return dateOrder;
            return sortOrder._id === -1
              ? String(second._id).localeCompare(String(first._id))
              : String(first._id).localeCompare(String(second._id));
          });
          return result.slice(offset, offset + pageSize).map((document) => ({ ...document }));
        },
      };
      return cursor;
    },
    countDocuments: async (filter: Document) =>
      documents.filter((document) => matches(document, filter)).length,
    deleteOne: async (filter: Document) => {
      const index = documents.findIndex((document) => matches(document, filter));
      if (index < 0) return { deletedCount: 0 };
      documents.splice(index, 1);
      return { deletedCount: 1 };
    },
    deleteMany: async (filter: Document) => {
      const owned = documents.filter((document) => matches(document, filter));
      for (const document of owned) {
        documents.splice(documents.indexOf(document), 1);
      }
      return { deletedCount: owned.length };
    },
  };

  return {
    db: {
      collection: () => collection,
    } as unknown as Db,
    documents,
  };
}

test("notification schemas are strict and constrain list pagination and filters", () => {
  const patientId = new ObjectId();
  const appointmentId = new ObjectId();
  const event = consultationStartedEvent({ appointmentId, patientId });

  assert.equal(notificationEventSchema.safeParse(event).success, true);
  assert.equal(notificationEventSchema.safeParse({ ...event, extra: "value" }).success, false);
  assert.equal(notificationEventSchema.safeParse({ ...event, message: "x".repeat(301) }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ page: "2", limit: "50", readStatus: "unread" }).success, true);
  assert.equal(notificationListQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ readStatus: "other" }).success, false);
});

test("event helpers cover required business events with non-clinical messages", () => {
  const appointmentId = new ObjectId();
  const paymentId = new ObjectId();
  const consultationId = new ObjectId();
  const reviewId = new ObjectId();
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = { appointmentId, patientId, doctorUserId };
  const events = [
    ...appointmentBookedEvents(appointment),
    ...appointmentCancelledEvents(appointment),
    ...paymentConfirmedEvents({ paymentId, patientId, doctorUserId }),
    consultationStartedEvent({ appointmentId, patientId }),
    consultationCompletedEvent({ appointmentId, patientId }),
    prescriptionAvailableEvent({ consultationId, patientId }),
    newReviewEvent({ reviewId, doctorUserId }),
  ];

  assert.deepEqual(
    new Set(events.map((event) => event.type)),
    new Set([
      "appointment_booked",
      "appointment_cancelled",
      "payment_confirmed",
      "consultation_started",
      "consultation_completed",
      "prescription_available",
      "new_review",
    ]),
  );
  assert.equal(new Set(events.map((event) => event.eventKey)).size, events.length);
  const renderedText = events.map(({ title, message }) => `${title} ${message}`).join(" ");
  assert.doesNotMatch(renderedText, /symptom|prescription name|dosage|password|token|amount/i);
});

test("notification event keys deduplicate concurrent delivery per recipient", async () => {
  const { db, documents } = createMemoryDb();
  const patientId = new ObjectId();
  const events = appointmentBookedEvents({
    appointmentId: new ObjectId(),
    patientId,
    doctorUserId: new ObjectId(),
  });
  const patientEvent = events[0];
  const doctorEvent = events[1];
  assert.ok(patientEvent);
  assert.ok(doctorEvent);

  const results = await Promise.all([
    createNotification(db, patientEvent),
    createNotification(db, patientEvent),
    createNotification(db, doctorEvent),
  ]);
  assert.equal(results.filter((result) => result === "created").length, 2);
  assert.equal(results.filter((result) => result === "existing").length, 1);
  assert.equal(documents.length, 2);
  assert.equal(new Set(documents.map((document) => document.eventKey)).size, 2);
  assert.equal(documents.every((document) => document.isRead === false && document.readAt === null), true);
});

test("notification list, read state, deletion, and clear operations enforce recipient ownership", async () => {
  const { db, documents } = createMemoryDb();
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const appointmentIds = [new ObjectId(), new ObjectId(), new ObjectId()];

  for (const appointmentId of appointmentIds) {
    await createNotification(
      db,
      consultationStartedEvent({ appointmentId, patientId }),
    );
  }
  await createNotification(
    db,
    consultationStartedEvent({
      appointmentId: new ObjectId(),
      patientId: otherPatientId,
    }),
  );
  const legacyDocument = documents.find((document) =>
    document.recipientId.equals(otherPatientId),
  );
  assert.ok(legacyDocument);
  delete legacyDocument.deletedAt;

  const firstPage = await listNotifications(db, patientId, {
    page: 1,
    limit: 2,
    readStatus: "all",
  });
  const secondPage = await listNotifications(db, patientId, {
    page: 2,
    limit: 2,
    readStatus: "all",
  });
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.data.length, 2);
  assert.equal(secondPage.data.length, 1);
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "unread",
  })).total, 3);
  assert.equal(await countUnreadNotifications(db, patientId), 3);

  const firstNotification = firstPage.data[0];
  assert.ok(firstNotification);
  const notificationId = new ObjectId(firstNotification.id);
  assert.equal(await markNotificationRead(db, otherPatientId, notificationId), null);
  const readNotification = await markNotificationRead(db, patientId, notificationId);
  assert.equal(readNotification?.isRead, true);
  const firstReadAt = readNotification?.readAt;
  assert.deepEqual(
    (await markNotificationRead(db, patientId, notificationId))?.readAt,
    firstReadAt,
  );
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "read",
  })).total, 1);

  const deletedAppointmentId = appointmentIds[1];
  assert.ok(deletedAppointmentId);
  const deletedEvent = consultationStartedEvent({
    appointmentId: deletedAppointmentId,
    patientId,
  });
  const deletedDocument = documents.find((document) => document.eventKey === deletedEvent.eventKey);
  assert.ok(deletedDocument);
  assert.equal(await deleteNotification(db, otherPatientId, deletedDocument._id), false);
  assert.equal(await deleteNotification(db, patientId, deletedDocument._id), true);
  const deletedAt = deletedDocument.deletedAt;
  assert.ok(deletedAt instanceof Date);
  assert.equal(await deleteNotification(db, patientId, deletedDocument._id), false);
  assert.equal(await markNotificationRead(db, patientId, deletedDocument._id), null);
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "all",
  })).total, 2);
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "unread",
  })).total, 1);
  assert.equal(await countUnreadNotifications(db, patientId), 1);

  assert.equal(await markAllNotificationsRead(db, patientId), 1);
  assert.equal(deletedDocument.isRead, false);
  assert.equal(await countUnreadNotifications(db, patientId), 0);
  assert.equal(await deleteNotification(db, otherPatientId, notificationId), false);
  assert.equal(await clearNotifications(db, patientId), 2);
  assert.equal(await clearNotifications(db, patientId), 0);
  assert.equal(documents.length, 4);
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "all",
  })).total, 0);
  assert.equal((await listNotifications(db, otherPatientId, {
    page: 1,
    limit: 10,
    readStatus: "all",
  })).total, 1);
  assert.equal((await markNotificationRead(db, otherPatientId, legacyDocument._id))?.isRead, true);

  assert.equal(await createNotification(db, deletedEvent), "existing");
  assert.equal(documents.length, 4);
  assert.deepEqual(deletedDocument.deletedAt, deletedAt);
  assert.equal((await listNotifications(db, patientId, {
    page: 1,
    limit: 10,
    readStatus: "all",
  })).total, 0);
  assert.equal(String(legacyDocument.recipientId), String(otherPatientId));
  assert.equal(legacyDocument.deletedAt, undefined);
});

test("notification endpoints require an authenticated recipient and disable caching", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/api/notifications`;
  const requests: Array<{ path: string; method: string }> = [
    { path: "", method: "GET" },
    { path: "/unread-count", method: "GET" },
    { path: "/read-all", method: "PATCH" },
    { path: `/${new ObjectId()}/read`, method: "PATCH" },
    { path: "", method: "DELETE" },
    { path: `/${new ObjectId()}`, method: "DELETE" },
  ];

  for (const request of requests) {
    const response = await fetch(`${baseUrl}${request.path}`, { method: request.method });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});

test("notification persistence failures are logged without propagating into business paths", async () => {
  const failingDb = {
    collection: () => ({
      updateOne: async () => {
        throw new Error("private notification payload");
      },
    }),
  } as unknown as Db;
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);

  try {
    await assert.doesNotReject(() =>
      persistNotificationsSafely(
        failingDb,
        [
          consultationStartedEvent({
            appointmentId: new ObjectId(),
            patientId: new ObjectId(),
          }),
        ],
      ),
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0]?.[0], "Notification persistence failed.");
  assert.doesNotMatch(JSON.stringify(warnings), /private notification payload/i);
});

test("reminder events use distinct event keys per window and per follow-up", () => {
  const appointmentId = new ObjectId();
  const patientId = new ObjectId();
  const consultationId = new ObjectId();

  const oneHour = appointmentReminderEvent({ appointmentId, patientId, windowLabel: "1 hour" });
  const day = appointmentReminderEvent({ appointmentId, patientId, windowLabel: "24 hours" });
  assert.notEqual(oneHour.eventKey, day.eventKey);
  assert.equal(oneHour.type, "appointment_reminder");
  assert.equal(oneHour.resourceType, "appointment");
  // একই window দুবার — একই key (duplicate প্রতিরোধ)।
  assert.equal(
    appointmentReminderEvent({ appointmentId, patientId, windowLabel: "1 hour" }).eventKey,
    oneHour.eventKey,
  );

  const followUp = followUpReminderEvent({
    consultationId,
    patientId,
    doctorName: "Dr. Farhana Rahman",
  });
  assert.equal(followUp.type, "follow_up_reminder");
  assert.equal(followUp.resourceType, "consultation");
  assert.equal(followUp.eventKey.includes(consultationId.toHexString()), true);
  // Reminder message-এ কোনো diagnosis/medication নির্দেশ নেই।
  assert.equal(/diagnos|medicine|dose|mg/i.test(followUp.message), false);
  assert.equal(/diagnos|medicine|dose|mg/i.test(oneHour.message), false);
});

test("reminder cycle creates appointment and follow-up reminders without duplicates", async () => {
  const now = new Date("2026-12-26T12:00:00.000Z");
  const patientId = new ObjectId();
  const appointmentId = new ObjectId();
  const consultationId = new ObjectId();

  // 1 hour window-এ একটি confirmed appointment।
  const appointment = {
    _id: appointmentId,
    patientId,
    status: "confirmed",
    startAt: new Date(now.getTime() + 60 * 60 * 1000),
  };
  // followUpDate অতীত — reminder প্রাপ্য।
  const consultation = {
    _id: consultationId,
    patientId,
    doctorName: "Dr. Farhana Rahman",
    followUpDate: new Date(now.getTime() - 60 * 60 * 1000),
  };

  const notifications: NotificationDocument[] = [];
  const matches = (document: Document, filter: Document): boolean =>
    Object.entries(filter).every(([key, value]) => {
      const current = document[key];
      if (value === null) return current === null || current === undefined;
      if (current instanceof ObjectId && value instanceof ObjectId) return current.equals(value);
      if (typeof value === "object" && value !== null && "$gte" in value) {
        return current instanceof Date && current >= (value as { $gte: Date }).$gte;
      }
      return current === value;
    });

  const notificationCollection = {
    createIndex: async () => "idx",
    updateOne: async (filter: Document, update: Document) => {
      const existing = notifications.find((document) => matches(document, filter));
      if (existing) return { matchedCount: 1, modifiedCount: 0, upsertedCount: 0 };
      const fields = update.$setOnInsert as NotificationDocument | undefined;
      if (!fields) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      notifications.push(fields);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
  };

  const appointmentCollection = {
    find: (filter: Document) => ({
      limit: () => ({
        toArray: async () =>
          matches(appointment, filter) &&
          appointment.startAt >= (filter.startAt as { $gte: Date }).$gte &&
          appointment.startAt <= (filter.startAt as { $lte: Date }).$lte
            ? [appointment]
            : [],
      }),
    }),
  };

  const consultationCollection = {
    find: (filter: Document) => ({
      limit: () => ({
        toArray: async () =>
          consultation.followUpDate <= (filter.followUpDate as { $lte: Date }).$lte
            ? [consultation]
            : [],
      }),
    }),
  };

  const db = {
    collection(name: string) {
      if (name === "notifications") return notificationCollection;
      if (name === "appointments") return appointmentCollection;
      if (name === "consultations") return consultationCollection;
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;

  const first = await runReminderCycle(db, now);
  assert.equal(first.appointmentReminders, 1);
  assert.equal(first.followUpReminders, 1);
  assert.equal(notifications.length, 2);

  // দ্বিতীয় cycle — duplicate তৈরি হয় না।
  const second = await runReminderCycle(db, now);
  assert.equal(second.appointmentReminders, 0);
  assert.equal(second.followUpReminders, 0);
  assert.equal(notifications.length, 2);
  assert.equal(second.skipped, 2);
});
