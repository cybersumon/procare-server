import { ObjectId, type Db } from "mongodb";

import { APPOINTMENT_COLLECTION } from "./appointments.js";
import { CONSULTATION_COLLECTION } from "./consultations.js";
import {
  appointmentReminderEvent,
  createNotification,
  ensureNotificationIndexes,
  followUpReminderEvent,
} from "./notifications.js";

/**
 * Reminder window — appointment শুরুর কত আগে reminder পাঠাই।
 * একাধিক window থাকলে প্রতিটির জন্য আলাদা eventKey (eventVersion) ব্যবহার করি,
 * তাই একই window-এ duplicate reminder কখনো তৈরি হয় না।
 */
export const REMINDER_WINDOWS = [
  { label: "24 hours", ms: 24 * 60 * 60 * 1000 },
  { label: "1 hour", ms: 60 * 60 * 1000 },
] as const;

export interface ReminderRunSummary {
  appointmentReminders: number;
  followUpReminders: number;
  skipped: number;
  startedAt: string;
  finishedAt: string;
}

/**
 * একটি reminder cycle চালাই।
 * - Upcoming confirmed appointment-এর জন্য window অনুযায়ী reminder।
 * - Consultation-এ doctor-defined followUpDate থাকলে follow-up reminder।
 * Duplicate প্রতিরোধ eventKey unique index দিয়ে (createNotification "existing" ফেরত দেয়)।
 * কোনো email/SMS পাঠাই না — শুধু in-app notification (provider verified নয়)।
 */
export async function runReminderCycle(
  db: Db,
  now = new Date(),
): Promise<ReminderRunSummary> {
  const startedAt = new Date();
  await ensureNotificationIndexes(db);

  let appointmentReminders = 0;
  let followUpReminders = 0;
  let skipped = 0;

  const appointments = db.collection(APPOINTMENT_COLLECTION);
  const consultations = db.collection(CONSULTATION_COLLECTION);

  // ── Upcoming appointment reminder ──
  for (const window of REMINDER_WINDOWS) {
    const windowStart = new Date(now.getTime() + window.ms - 5 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + window.ms + 5 * 60 * 1000);
    const due = await appointments
      .find({
        status: "confirmed",
        startAt: { $gte: windowStart, $lte: windowEnd },
      })
      .limit(200)
      .toArray();

    for (const appointment of due) {
      if (!(appointment._id instanceof ObjectId) || !(appointment.patientId instanceof ObjectId)) {
        skipped += 1;
        continue;
      }
      const result = await createNotification(
        db,
        appointmentReminderEvent({
          appointmentId: appointment._id,
          patientId: appointment.patientId,
          windowLabel: window.label,
        }),
      );
      if (result === "created") appointmentReminders += 1;
      else skipped += 1;
    }
  }

  // ── Doctor-defined follow-up reminder ──
  // followUpDate আজ বা অতীত হয়ে গেলে এবং এখনো reminder না গেলে পাঠাই।
  const followUps = await consultations
    .find({
      followUpDate: { $exists: true, $ne: null, $lte: now },
    })
    .limit(200)
    .toArray();

  for (const consultation of followUps) {
    if (
      !(consultation._id instanceof ObjectId) ||
      !(consultation.patientId instanceof ObjectId)
    ) {
      skipped += 1;
      continue;
    }
    const result = await createNotification(
      db,
      followUpReminderEvent({
        consultationId: consultation._id,
        patientId: consultation.patientId,
        doctorName: String(consultation.doctorName ?? "your doctor"),
      }),
    );
    if (result === "created") followUpReminders += 1;
    else skipped += 1;
  }

  const finishedAt = new Date();
  return {
    appointmentReminders,
    followUpReminders,
    skipped,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
  };
}

let reminderTimer: NodeJS.Timeout | undefined;

/**
 * Periodic reminder scheduler — `REMINDER_INTERVAL_MS` (default 5 মিনিট)।
 * Server startup-এ চালু হয়; `stopReminderScheduler()` দিয়ে বন্ধ।
 */
export function startReminderScheduler(
  intervalMs = Number(process.env.REMINDER_INTERVAL_MS ?? 5 * 60 * 1000),
): void {
  if (reminderTimer) return;
  if (!Number.isFinite(intervalMs) || intervalMs < 60_000) return;

  reminderTimer = setInterval(() => {
    void (async () => {
      try {
        const { getMongoConnection } = await import("../config/database.js");
        const { db } = await getMongoConnection();
        await runReminderCycle(db);
      } catch {
        console.warn("Reminder cycle failed.");
      }
    })();
  }, intervalMs);
  reminderTimer.unref?.();
}

export function stopReminderScheduler(): void {
  if (reminderTimer) {
    clearInterval(reminderTimer);
    reminderTimer = undefined;
  }
}
