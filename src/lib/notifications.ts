import {
  MongoServerError,
  ObjectId,
  type Db,
  type Document,
  type Filter,
} from "mongodb";
import { z } from "zod";

export const NOTIFICATION_COLLECTION = "notifications";

export const notificationTypeSchema = z.enum([
  "appointment_booked",
  "payment_confirmed",
  "appointment_cancelled",
  "appointment_rescheduled",
  "consultation_started",
  "consultation_completed",
  "prescription_available",
  "new_review",
  // Reminder — upcoming appointment ও doctor-defined follow-up।
  "appointment_reminder",
  "follow_up_reminder",
]);

export const notificationResourceTypeSchema = z.enum([
  "appointment",
  "payment",
  "consultation",
  "review",
]);

export const notificationEventSchema = z
  .object({
    recipientId: z.instanceof(ObjectId),
    type: notificationTypeSchema,
    title: z.string().trim().min(1).max(120),
    message: z.string().trim().min(1).max(300),
    resourceType: notificationResourceTypeSchema,
    resourceId: z.instanceof(ObjectId),
    eventKey: z.string().trim().min(1).max(512).regex(/^[A-Za-z0-9:_-]+$/),
  })
  .strict();

export const notificationListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(1_000_000).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    readStatus: z.enum(["all", "read", "unread"]).default("all"),
  })
  .strict();

export type NotificationEvent = z.infer<typeof notificationEventSchema>;
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;
export type NotificationType = z.infer<typeof notificationTypeSchema>;
export type NotificationResourceType = z.infer<typeof notificationResourceTypeSchema>;

export interface NotificationDocument extends Document {
  _id: ObjectId;
  recipientId: ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  resourceType: NotificationResourceType;
  resourceId: ObjectId;
  eventKey: string;
  isRead: boolean;
  readAt: Date | null;
  createdAt: Date;
  deletedAt?: Date | null;
}

export interface AppointmentNotificationContext {
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
}

let notificationIndexesPromise: Promise<void> | undefined;

export function ensureNotificationIndexes(db: Db): Promise<void> {
  notificationIndexesPromise ??= Promise.all([
    db.collection(NOTIFICATION_COLLECTION).createIndex(
      { eventKey: 1 },
      { unique: true, name: "notification_event_key_unique" },
    ),
    db.collection(NOTIFICATION_COLLECTION).createIndex(
      { recipientId: 1, isRead: 1, createdAt: -1, _id: -1 },
      { name: "notification_recipient_read_created" },
    ),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      notificationIndexesPromise = undefined;
      throw error;
    });

  return notificationIndexesPromise;
}

function createEvent(input: NotificationEvent): NotificationEvent {
  return notificationEventSchema.parse(input);
}

function createRecipientEvent(input: {
  recipientId: ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  resourceType: NotificationResourceType;
  resourceId: ObjectId;
  /** একই resource-এর ভিন্ন ভিন্ন event আলাদা করতে (যেমন reminder window)। */
  eventVersion?: number | string;
}): NotificationEvent {
  const { eventVersion, ...event } = input;
  return createEvent({
    ...event,
    eventKey: [
      input.type,
      input.resourceId.toHexString(),
      ...(eventVersion === undefined ? [] : [String(eventVersion)]),
      input.recipientId.toHexString(),
    ].join(":"),
  });
}

export function appointmentBookedEvents(
  appointment: AppointmentNotificationContext,
): NotificationEvent[] {
  return [
    createRecipientEvent({
      recipientId: appointment.patientId,
      type: "appointment_booked",
      title: "Appointment booked",
      message: "Your appointment has been booked.",
      resourceType: "appointment",
      resourceId: appointment.appointmentId,
    }),
    createRecipientEvent({
      recipientId: appointment.doctorUserId,
      type: "appointment_booked",
      title: "New appointment",
      message: "A new appointment has been booked for you.",
      resourceType: "appointment",
      resourceId: appointment.appointmentId,
    }),
  ];
}

export function appointmentCancelledEvents(
  appointment: AppointmentNotificationContext,
): NotificationEvent[] {
  return [
    createRecipientEvent({
      recipientId: appointment.patientId,
      type: "appointment_cancelled",
      title: "Appointment cancelled",
      message: "Your appointment has been cancelled.",
      resourceType: "appointment",
      resourceId: appointment.appointmentId,
    }),
    createRecipientEvent({
      recipientId: appointment.doctorUserId,
      type: "appointment_cancelled",
      title: "Appointment cancelled",
      message: "An assigned appointment has been cancelled.",
      resourceType: "appointment",
      resourceId: appointment.appointmentId,
    }),
  ];
}

export function appointmentRescheduledEvents(input: {
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
  rescheduleCount: number;
}): NotificationEvent[] {
  return [
    createRecipientEvent({
      recipientId: input.patientId,
      type: "appointment_rescheduled",
      title: "Appointment rescheduled",
      message: "Your appointment time has been updated.",
      resourceType: "appointment",
      resourceId: input.appointmentId,
      eventVersion: input.rescheduleCount,
    }),
    createRecipientEvent({
      recipientId: input.doctorUserId,
      type: "appointment_rescheduled",
      title: "Appointment rescheduled",
      message: "An assigned appointment time has been updated.",
      resourceType: "appointment",
      resourceId: input.appointmentId,
      eventVersion: input.rescheduleCount,
    }),
  ];
}

export function paymentConfirmedEvents(input: {
  paymentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
}): NotificationEvent[] {
  return [
    createRecipientEvent({
      recipientId: input.patientId,
      type: "payment_confirmed",
      title: "Payment confirmed",
      message: "Your appointment payment has been verified.",
      resourceType: "payment",
      resourceId: input.paymentId,
    }),
    createRecipientEvent({
      recipientId: input.doctorUserId,
      type: "payment_confirmed",
      title: "Payment confirmed",
      message: "An assigned appointment payment has been verified.",
      resourceType: "payment",
      resourceId: input.paymentId,
    }),
  ];
}

export function consultationStartedEvent(input: {
  appointmentId: ObjectId;
  patientId: ObjectId;
}): NotificationEvent {
  return createRecipientEvent({
    recipientId: input.patientId,
    type: "consultation_started",
    title: "Consultation started",
    message: "Your consultation is now in progress.",
    resourceType: "appointment",
    resourceId: input.appointmentId,
  });
}

export function consultationCompletedEvent(input: {
  appointmentId: ObjectId;
  patientId: ObjectId;
}): NotificationEvent {
  return createRecipientEvent({
    recipientId: input.patientId,
    type: "consultation_completed",
    title: "Consultation completed",
    message: "Your consultation has been marked complete.",
    resourceType: "appointment",
    resourceId: input.appointmentId,
  });
}

export function prescriptionAvailableEvent(input: {
  consultationId: ObjectId;
  patientId: ObjectId;
}): NotificationEvent {
  return createRecipientEvent({
    recipientId: input.patientId,
    type: "prescription_available",
    title: "Prescription available",
    message: "A prescription is available in your consultation record.",
    resourceType: "consultation",
    resourceId: input.consultationId,
  });
}

export function newReviewEvent(input: {
  reviewId: ObjectId;
  doctorUserId: ObjectId;
}): NotificationEvent {
  return createRecipientEvent({
    recipientId: input.doctorUserId,
    type: "new_review",
    title: "New review",
    message: "A patient has left a review for a completed appointment.",
    resourceType: "review",
    resourceId: input.reviewId,
  });
}

/**
 * Upcoming appointment reminder — একই appointment-এর জন্য একবারই (eventKey unique)।
 * `windowLabel` (যেমন "1 hour") message-এ যায়; eventKey-তে slug ব্যবহার করি
 * কারণ eventKey regex শুধু [A-Za-z0-9:_-] অনুমোদন করে।
 */
export function appointmentReminderEvent(input: {
  appointmentId: ObjectId;
  patientId: ObjectId;
  windowLabel: string;
}): NotificationEvent {
  const windowSlug = input.windowLabel.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return createRecipientEvent({
    recipientId: input.patientId,
    type: "appointment_reminder",
    title: "Upcoming appointment",
    message: `Your appointment starts in about ${input.windowLabel}.`,
    resourceType: "appointment",
    resourceId: input.appointmentId,
    eventVersion: windowSlug,
  });
}

/**
 * Doctor-defined follow-up reminder — consultation-এ followUpDate থাকলে।
 * একই follow-up-এর জন্য একবারই (eventKey unique)।
 */
export function followUpReminderEvent(input: {
  consultationId: ObjectId;
  patientId: ObjectId;
  doctorName: string;
}): NotificationEvent {
  return createRecipientEvent({
    recipientId: input.patientId,
    type: "follow_up_reminder",
    title: "Follow-up reminder",
    message: `Your doctor ${input.doctorName} recommended a follow-up visit.`,
    resourceType: "consultation",
    resourceId: input.consultationId,
  });
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    (error instanceof MongoServerError && error.code === 11000) ||
    (error instanceof Error && "code" in error && error.code === 11000)
  );
}

export async function createNotification(
  db: Db,
  eventInput: NotificationEvent,
): Promise<"created" | "existing"> {
  await ensureNotificationIndexes(db);
  const event = notificationEventSchema.parse(eventInput);
  const collection = db.collection<NotificationDocument>(NOTIFICATION_COLLECTION);
  const notification: NotificationDocument = {
    _id: new ObjectId(),
    ...event,
    isRead: false,
    readAt: null,
    createdAt: new Date(),
    deletedAt: null,
  };

  try {
    const result = await collection.updateOne(
      { eventKey: event.eventKey },
      { $setOnInsert: notification },
      { upsert: true },
    );
    return result.upsertedCount === 1 ? "created" : "existing";
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const existing = await collection.findOne({ eventKey: event.eventKey });
    if (!existing) throw error;
    return "existing";
  }
}

export async function persistNotificationsSafely(
  db: Db,
  events: readonly NotificationEvent[],
): Promise<void> {
  // Business event commit-এর পর notification লিখি; notification ব্যর্থতা মূল state ফিরিয়ে নেবে না।
  for (const event of events) {
    try {
      await createNotification(db, event);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "UnknownError";
      console.warn("Notification persistence failed.", { type: event.type, errorType });
    }
  }
}

export function serializeNotification(notification: NotificationDocument) {
  return {
    id: String(notification._id),
    recipientId: String(notification.recipientId),
    type: notification.type,
    title: notification.title,
    message: notification.message,
    resourceType: notification.resourceType,
    resourceId: String(notification.resourceId),
    eventKey: notification.eventKey,
    isRead: notification.isRead,
    readAt: notification.readAt,
    createdAt: notification.createdAt,
  };
}

function createRecipientFilter(
  recipientId: ObjectId,
  readStatus: NotificationListQuery["readStatus"],
): Filter<NotificationDocument> {
  const filter: Filter<NotificationDocument> = { recipientId, deletedAt: null };
  if (readStatus === "read") filter.isRead = true;
  if (readStatus === "unread") filter.isRead = false;
  return filter;
}

export async function listNotifications(
  db: Db,
  recipientId: ObjectId,
  query: NotificationListQuery,
) {
  await ensureNotificationIndexes(db);
  const filter = createRecipientFilter(recipientId, query.readStatus);
  const collection = db.collection<NotificationDocument>(NOTIFICATION_COLLECTION);
  const [items, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return {
    data: items.map(serializeNotification),
    total,
    page: query.page,
    limit: query.limit,
  };
}

export async function countUnreadNotifications(
  db: Db,
  recipientId: ObjectId,
): Promise<number> {
  await ensureNotificationIndexes(db);
  return db
    .collection<NotificationDocument>(NOTIFICATION_COLLECTION)
    .countDocuments({ recipientId, isRead: false, deletedAt: null });
}

export async function markNotificationRead(
  db: Db,
  recipientId: ObjectId,
  notificationId: ObjectId,
) {
  await ensureNotificationIndexes(db);
  const collection = db.collection<NotificationDocument>(NOTIFICATION_COLLECTION);
  await collection.updateOne(
    { _id: notificationId, recipientId, isRead: false, deletedAt: null },
    { $set: { isRead: true, readAt: new Date() } },
  );
  const notification = await collection.findOne({
    _id: notificationId,
    recipientId,
    deletedAt: null,
  });
  return notification ? serializeNotification(notification) : null;
}

export async function markAllNotificationsRead(
  db: Db,
  recipientId: ObjectId,
): Promise<number> {
  await ensureNotificationIndexes(db);
  const result = await db.collection<NotificationDocument>(NOTIFICATION_COLLECTION).updateMany(
    { recipientId, isRead: false, deletedAt: null },
    { $set: { isRead: true, readAt: new Date() } },
  );
  return result.modifiedCount;
}

export async function deleteNotification(
  db: Db,
  recipientId: ObjectId,
  notificationId: ObjectId,
): Promise<boolean> {
  await ensureNotificationIndexes(db);
  const result = await db
    .collection<NotificationDocument>(NOTIFICATION_COLLECTION)
    .updateOne(
      { _id: notificationId, recipientId, deletedAt: null },
      { $set: { deletedAt: new Date() } },
    );
  return result.matchedCount === 1;
}

export async function clearNotifications(
  db: Db,
  recipientId: ObjectId,
): Promise<number> {
  await ensureNotificationIndexes(db);
  const result = await db
    .collection<NotificationDocument>(NOTIFICATION_COLLECTION)
    .updateMany(
      { recipientId, deletedAt: null },
      { $set: { deletedAt: new Date() } },
    );
  return result.modifiedCount;
}
