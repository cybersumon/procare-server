import { randomUUID } from "node:crypto";
import {
  MongoServerError,
  ObjectId,
  type Db,
  type Document,
  type MongoClient,
} from "mongodb";

import {
  APPOINTMENT_COLLECTION,
  acquireAppointmentLifecycleGuard,
} from "./appointments.js";
import { createDailyProvider, DailyProviderError, type DailyProvider, type DailyRoom } from "./daily.js";

export const CONSULTATION_MEETING_COLLECTION = "consultation_meetings";

const MEETING_TOKEN_LIFETIME_SECONDS = 5 * 60;
const ROOM_LIFETIME_SECONDS = 12 * 60 * 60;
const MEETING_LEASE_MS = 60_000;

interface ConsultationMeeting extends Document {
  appointmentId: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
  roomName?: string;
  roomUrl?: string;
  state: "provisioning" | "ready" | "closing" | "closed";
  leaseId?: string;
  leaseExpiresAt?: Date;
  tokenLeaseId?: string;
  tokenLeaseExpiresAt?: Date;
  closeLeaseId?: string;
  closeLeaseExpiresAt?: Date;
}

export interface ConsultationMeetingAppointment extends Document {
  _id: ObjectId;
  patientId: ObjectId;
  doctorUserId: ObjectId;
  status: string;
  mode: string;
}

type OnlineAppointment = ConsultationMeetingAppointment;

export type DailyProviderFactory = (apiKey: string) => DailyProvider;

export class MeetingSetupInProgressError extends Error {
  constructor() {
    super("Meeting setup is in progress.");
    this.name = "MeetingSetupInProgressError";
  }
}

export class MeetingNotReadyError extends Error {
  constructor() {
    super("Meeting is not available.");
    this.name = "MeetingNotReadyError";
  }
}

export class DailyConfigurationUnavailableError extends Error {
  constructor() {
    super("Daily meeting provider is not configured.");
    this.name = "DailyConfigurationUnavailableError";
  }
}

let consultationMeetingIndexesPromise: Promise<void> | undefined;

export function ensureConsultationMeetingIndexes(db: Db): Promise<void> {
  consultationMeetingIndexesPromise ??= db
    .collection(CONSULTATION_MEETING_COLLECTION)
    .createIndex({ appointmentId: 1 }, { unique: true })
    .then(() => undefined)
    .catch((error: unknown) => {
      consultationMeetingIndexesPromise = undefined;
      throw error;
    });

  return consultationMeetingIndexesPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    (error instanceof MongoServerError && error.code === 11000) ||
    (error instanceof Error && "code" in error && error.code === 11000)
  );
}

function assertMeetingBoundToAppointment(
  meeting: ConsultationMeeting,
  appointment: OnlineAppointment,
): void {
  if (
    !meeting.patientId.equals(appointment.patientId) ||
    !meeting.doctorUserId.equals(appointment.doctorUserId)
  ) {
    throw new MeetingNotReadyError();
  }
}

async function findMeeting(
  db: Db,
  appointmentId: ObjectId,
): Promise<ConsultationMeeting | null> {
  return db
    .collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION)
    .findOne({ appointmentId });
}

/**
 * Waiting room-এর জন্য meeting readiness অবস্থা।
 * কেবল প্রকৃত meeting record থেকে জানাই — room URL/token কখনো এখানে দিই না।
 * `ready` মানে doctor meeting শুরু করেছেন এবং patient join করতে পারবেন।
 */
export type MeetingReadiness = "not_started" | "preparing" | "ready" | "closed";

export async function getMeetingReadiness(
  db: Db,
  appointment: { _id: ObjectId; mode?: unknown; status?: unknown },
): Promise<MeetingReadiness> {
  if (appointment.mode !== "online") return "not_started";
  if (!["confirmed", "in_progress"].includes(String(appointment.status))) return "not_started";
  await ensureConsultationMeetingIndexes(db);
  const meeting = await findMeeting(db, appointment._id);
  if (!meeting) return "not_started";
  if (meeting.state === "ready") return "ready";
  if (meeting.state === "closed" || meeting.state === "closing") return "closed";
  return "preparing";
}

async function reserveMeeting(
  client: MongoClient,
  db: Db,
  appointment: OnlineAppointment,
): Promise<{ meeting: ConsultationMeeting; leaseId?: string }> {
  const meetings = db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION);
  const now = new Date();
  const session = client.startSession();
  try {
    const reservation = await session.withTransaction(async () => {
      const currentAppointment = await db
        .collection<OnlineAppointment>(APPOINTMENT_COLLECTION)
        .findOne(
          {
            _id: appointment._id,
            patientId: appointment.patientId,
            doctorUserId: appointment.doctorUserId,
            mode: "online",
            status: { $in: ["confirmed", "in_progress"] },
          },
          { session },
        );
      if (!currentAppointment) throw new MeetingNotReadyError();

      const meeting = await meetings.findOne(
        { appointmentId: appointment._id },
        { session },
      );
      if (meeting) {
        assertMeetingBoundToAppointment(meeting, currentAppointment);
        if (meeting.state === "ready") return { meeting };
        if (meeting.state === "closing" || meeting.state === "closed") {
          throw new MeetingNotReadyError();
        }
        const currentLeaseExpiry =
          meeting.leaseExpiresAt instanceof Date ? meeting.leaseExpiresAt.getTime() : 0;
        if (currentLeaseExpiry > now.getTime()) throw new MeetingSetupInProgressError();
      }

      const guardFilter: Document = {
        _id: currentAppointment._id,
        patientId: currentAppointment.patientId,
        doctorUserId: currentAppointment.doctorUserId,
        mode: "online",
        status: currentAppointment.status,
      };
      if (typeof currentAppointment.slotId === "string") {
        guardFilter.slotId = currentAppointment.slotId;
      }
      if (currentAppointment.startAt instanceof Date) {
        guardFilter.startAt = currentAppointment.startAt;
      }
      const guarded = await acquireAppointmentLifecycleGuard(
        db,
        session,
        guardFilter,
        now,
      );
      if (!guarded) throw new MeetingNotReadyError();

      const leaseId = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + MEETING_LEASE_MS);
      if (!meeting) {
        const newMeeting: ConsultationMeeting = {
          _id: new ObjectId(),
          appointmentId: appointment._id,
          patientId: currentAppointment.patientId,
          doctorUserId: currentAppointment.doctorUserId,
          roomName: `prc-${randomUUID()}`,
          state: "provisioning",
          leaseId,
          leaseExpiresAt,
          createdAt: now,
          updatedAt: now,
        };
        await meetings.insertOne(newMeeting, { session });
        return { meeting: newMeeting, leaseId };
      }

      const claim = await meetings.updateOne(
        {
          _id: meeting._id,
          appointmentId: appointment._id,
          state: "provisioning",
          $or: [
            { leaseExpiresAt: { $lte: now } },
            { leaseExpiresAt: { $exists: false } },
          ],
        },
        { $set: { leaseId, leaseExpiresAt, updatedAt: now } },
        { session },
      );
      if (claim.matchedCount !== 1) throw new MeetingSetupInProgressError();
      return {
        meeting: { ...meeting, leaseId, leaseExpiresAt },
        leaseId,
      };
    });
    if (!reservation) throw new MeetingNotReadyError();
    return reservation;
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const existing = await findMeeting(db, appointment._id);
      if (existing?.state === "ready") {
        assertMeetingBoundToAppointment(existing, appointment);
        return { meeting: existing };
      }
      if (existing?.state === "provisioning") throw new MeetingSetupInProgressError();
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

async function isAppointmentStillOnlineAndActive(db: Db, appointment: OnlineAppointment): Promise<boolean> {
  const active = await db.collection(APPOINTMENT_COLLECTION).findOne(
    {
      _id: appointment._id,
      patientId: appointment.patientId,
      doctorUserId: appointment.doctorUserId,
      mode: "online",
      status: { $in: ["confirmed", "in_progress"] },
    },
    { projection: { _id: 1 } },
  );
  return Boolean(active);
}

async function releaseTokenLease(
  db: Db,
  meeting: ConsultationMeeting,
  leaseId: string,
): Promise<void> {
  await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
    { _id: meeting._id, state: "ready", tokenLeaseId: leaseId },
    { $unset: { tokenLeaseId: "", tokenLeaseExpiresAt: "" }, $set: { updatedAt: new Date() } },
  );
}

async function createTokenWithRoomRecovery(
  db: Db,
  provider: DailyProvider,
  meeting: ConsultationMeeting,
  appointment: OnlineAppointment,
  leaseId: string,
  isOwner: boolean,
  participantName: "Clinician" | "Patient",
): Promise<{ token: string; expiresAt: number }> {
  if (!meeting.roomName) throw new MeetingNotReadyError();
  const tokenInput = {
    roomName: meeting.roomName,
    expiresAt: Math.floor(Date.now() / 1000) + MEETING_TOKEN_LIFETIME_SECONDS,
    isOwner,
    participantName,
  } as const;

  try {
    return {
      token: await provider.createMeetingToken(tokenInput),
      expiresAt: tokenInput.expiresAt,
    };
  } catch (error) {
    if (
      !(error instanceof DailyProviderError) ||
      (error.status !== 400 && error.status !== 404)
    ) {
      throw error;
    }
  }

  if (!(await isAppointmentStillOnlineAndActive(db, appointment))) {
    throw new MeetingNotReadyError();
  }
  const current = await findMeeting(db, appointment._id);
  if (
    !current ||
    current.state !== "ready" ||
    current.tokenLeaseId !== leaseId
  ) {
    throw new MeetingNotReadyError();
  }

  if (!current.roomName) throw new MeetingNotReadyError();
  const roomExpiresAt = Math.floor(Date.now() / 1000) + ROOM_LIFETIME_SECONDS;
  const room = await provider.createPrivateRoom(current.roomName, roomExpiresAt);
  const updated = await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
    {
      _id: current._id,
      appointmentId: appointment._id,
      state: "ready",
      tokenLeaseId: leaseId,
    },
    { $set: { roomUrl: room.url, updatedAt: new Date() } },
  );
  if (updated.matchedCount !== 1) throw new MeetingNotReadyError();

  return {
    token: await provider.createMeetingToken(tokenInput),
    expiresAt: tokenInput.expiresAt,
  };
}

async function issueMeetingAccess(
  db: Db,
  provider: DailyProvider,
  meeting: ConsultationMeeting,
  appointment: OnlineAppointment,
  isOwner: boolean,
  participantName: "Clinician" | "Patient",
) {
  assertMeetingBoundToAppointment(meeting, appointment);
  if (
    meeting.state !== "ready" ||
    typeof meeting.roomName !== "string" ||
    typeof meeting.roomUrl !== "string" ||
    !(await isAppointmentStillOnlineAndActive(db, appointment))
  ) {
    throw new MeetingNotReadyError();
  }

  const leaseId = randomUUID();
  const now = new Date();
  const claim = await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
    {
      _id: meeting._id,
      appointmentId: appointment._id,
      state: "ready",
      $or: [
        { tokenLeaseExpiresAt: { $lte: now } },
        { tokenLeaseExpiresAt: { $exists: false } },
      ],
    },
    {
      $set: {
        tokenLeaseId: leaseId,
        tokenLeaseExpiresAt: new Date(now.getTime() + MEETING_LEASE_MS),
        updatedAt: now,
      },
    },
  );
  if (claim.matchedCount !== 1) {
    const current = await findMeeting(db, appointment._id);
    if (!current || current.state !== "ready") throw new MeetingNotReadyError();
    throw new MeetingSetupInProgressError();
  }

  let tokenLeaseReleased = false;
  try {
    if (!(await isAppointmentStillOnlineAndActive(db, appointment))) {
      throw new MeetingNotReadyError();
    }
    const tokenResult = await createTokenWithRoomRecovery(
      db,
      provider,
      meeting,
      appointment,
      leaseId,
      isOwner,
      participantName,
    );
    const current = await findMeeting(db, appointment._id);
    if (
      !current ||
      current.state !== "ready" ||
      current.tokenLeaseId !== leaseId ||
      !(await isAppointmentStillOnlineAndActive(db, appointment))
    ) {
      throw new MeetingNotReadyError();
    }
    await releaseTokenLease(db, current, leaseId);
    tokenLeaseReleased = true;
    return {
      roomUrl: current.roomUrl,
      token: tokenResult.token,
      expiresAt: new Date(tokenResult.expiresAt * 1000).toISOString(),
    };
  } finally {
    if (!tokenLeaseReleased) await releaseTokenLease(db, meeting, leaseId);
  }
}

function isLeaseExpired(value: unknown, now: Date): boolean {
  return !(value instanceof Date) || value.getTime() <= now.getTime();
}

async function claimClosingState(
  db: Db,
  meeting: ConsultationMeeting,
): Promise<{ leaseId: string; meeting: ConsultationMeeting }> {
  const now = new Date();
  if (
    meeting.state === "provisioning" &&
    !isLeaseExpired(meeting.leaseExpiresAt, now)
  ) {
    throw new MeetingSetupInProgressError();
  }
  if (
    meeting.state === "ready" &&
    !isLeaseExpired(meeting.tokenLeaseExpiresAt, now)
  ) {
    throw new MeetingSetupInProgressError();
  }
  if (
    meeting.state === "closing" &&
    !isLeaseExpired(meeting.closeLeaseExpiresAt, now)
  ) {
    throw new MeetingSetupInProgressError();
  }
  if (meeting.state === "closed") throw new MeetingNotReadyError();

  const leaseId = randomUUID();
  const stateFilters: Record<string, unknown>[] = [
    {
      state: "ready",
      $or: [
        { tokenLeaseExpiresAt: { $lte: now } },
        { tokenLeaseExpiresAt: { $exists: false } },
      ],
    },
    {
      state: "provisioning",
      $or: [
        { leaseExpiresAt: { $lte: now } },
        { leaseExpiresAt: { $exists: false } },
      ],
    },
    {
      state: "closing",
      $or: [
        { closeLeaseExpiresAt: { $lte: now } },
        { closeLeaseExpiresAt: { $exists: false } },
      ],
    },
  ];
  const claimed = await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
    {
      _id: meeting._id,
      appointmentId: meeting.appointmentId,
      $or: stateFilters,
    },
    {
      $set: {
        state: "closing",
        closeLeaseId: leaseId,
        closeLeaseExpiresAt: new Date(now.getTime() + MEETING_LEASE_MS),
        updatedAt: now,
      },
      $unset: {
        leaseId: "",
        leaseExpiresAt: "",
        tokenLeaseId: "",
        tokenLeaseExpiresAt: "",
      },
    },
  );
  if (claimed.matchedCount !== 1) throw new MeetingSetupInProgressError();
  return {
    leaseId,
    meeting: {
      ...meeting,
      state: "closing",
      closeLeaseId: leaseId,
      closeLeaseExpiresAt: new Date(now.getTime() + MEETING_LEASE_MS),
    },
  };
}

export async function startOnlineConsultationMeeting(
  client: MongoClient,
  db: Db,
  appointment: OnlineAppointment,
  apiKey: string | undefined,
  providerFactory: DailyProviderFactory = createDailyProvider,
) {
  if (!apiKey) throw new DailyConfigurationUnavailableError();
  if (appointment.mode !== "online" || !["confirmed", "in_progress"].includes(appointment.status)) {
    throw new MeetingNotReadyError();
  }

  if (!(await isAppointmentStillOnlineAndActive(db, appointment))) {
    throw new MeetingNotReadyError();
  }

  await ensureConsultationMeetingIndexes(db);
  const provider = providerFactory(apiKey);
  const reservation = await reserveMeeting(client, db, appointment);
  if (reservation.meeting.state === "ready") {
    return issueMeetingAccess(
      db,
      provider,
      reservation.meeting,
      appointment,
      true,
      "Clinician",
    );
  }
  if (!reservation.leaseId) throw new MeetingSetupInProgressError();

  let room: DailyRoom;
  try {
    const roomExpiresAt = Math.floor(Date.now() / 1000) + ROOM_LIFETIME_SECONDS;
    if (!reservation.meeting.roomName) throw new MeetingNotReadyError();
    room = await provider.createPrivateRoom(reservation.meeting.roomName, roomExpiresAt);
  } catch (error) {
    await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
      {
        appointmentId: appointment._id,
        state: "provisioning",
        leaseId: reservation.leaseId,
      },
      {
        $set: { leaseExpiresAt: new Date(0), updatedAt: new Date() },
        $unset: { leaseId: "" },
      },
    );
    throw error;
  }

  if (!(await isAppointmentStillOnlineAndActive(db, appointment))) {
    try {
      await provider.closeRoom(room.name);
      await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
        {
          appointmentId: appointment._id,
          state: "provisioning",
          leaseId: reservation.leaseId,
        },
        {
          $set: { state: "closed", closedAt: new Date(), updatedAt: new Date() },
          $unset: { leaseId: "", leaseExpiresAt: "" },
        },
      );
    } catch (error) {
      await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
        {
          appointmentId: appointment._id,
          state: "provisioning",
          leaseId: reservation.leaseId,
        },
        {
          $set: { leaseExpiresAt: new Date(0), updatedAt: new Date() },
          $unset: { leaseId: "" },
        },
      );
      throw error;
    }
    throw new MeetingNotReadyError();
  }

  const saved = await db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION).updateOne(
    {
      appointmentId: appointment._id,
      state: "provisioning",
      leaseId: reservation.leaseId,
    },
    {
      $set: { state: "ready", roomUrl: room.url, updatedAt: new Date() },
      $unset: { leaseId: "", leaseExpiresAt: "" },
    },
  );
  let meeting = reservation.meeting;
  if (saved.matchedCount === 1) {
    meeting = { ...meeting, state: "ready", roomUrl: room.url };
  } else {
    const current = await findMeeting(db, appointment._id);
    if (!current || current.state !== "ready") throw new MeetingSetupInProgressError();
    meeting = current;
  }

  return issueMeetingAccess(db, provider, meeting, appointment, true, "Clinician");
}

export async function joinOnlineConsultationMeeting(
  db: Db,
  appointment: OnlineAppointment,
  apiKey: string | undefined,
  providerFactory: DailyProviderFactory = createDailyProvider,
) {
  if (!apiKey) throw new DailyConfigurationUnavailableError();
  if (appointment.mode !== "online" || !["confirmed", "in_progress"].includes(appointment.status)) {
    throw new MeetingNotReadyError();
  }

  await ensureConsultationMeetingIndexes(db);
  const meeting = await findMeeting(db, appointment._id);
  if (!meeting || meeting.state === "closed") throw new MeetingNotReadyError();
  assertMeetingBoundToAppointment(meeting, appointment);
  if (meeting.state === "closing") throw new MeetingNotReadyError();
  if (meeting.state !== "ready") throw new MeetingSetupInProgressError();

  return issueMeetingAccess(
    db,
    providerFactory(apiKey),
    meeting,
    appointment,
    false,
    "Patient",
  );
}

export async function closeConsultationMeeting(
  db: Db,
  appointment: ConsultationMeetingAppointment,
  apiKey: string | undefined,
  providerFactory: DailyProviderFactory = createDailyProvider,
): Promise<void> {
  await ensureConsultationMeetingIndexes(db);
  const meetings = db.collection<ConsultationMeeting>(CONSULTATION_MEETING_COLLECTION);
  let meeting = await findMeeting(db, appointment._id);
  if (!meeting && appointment.mode === "online" && appointment.status === "in_progress") {
    const now = new Date();
    const tombstone: ConsultationMeeting = {
      _id: new ObjectId(),
      appointmentId: appointment._id,
      patientId: appointment.patientId,
      doctorUserId: appointment.doctorUserId,
      state: "closed",
      createdAt: now,
      updatedAt: now,
      closedAt: now,
    };
    try {
      await meetings.insertOne(tombstone);
      return;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      meeting = await findMeeting(db, appointment._id);
      if (!meeting) throw error;
    }
  }
  if (!meeting || meeting.state === "closed") return;
  if (
    !meeting.patientId.equals(appointment.patientId) ||
    !meeting.doctorUserId.equals(appointment.doctorUserId)
  ) {
    throw new MeetingNotReadyError();
  }
  if (!apiKey) throw new DailyConfigurationUnavailableError();

  const closing = await claimClosingState(db, meeting);
  if (!closing.meeting.roomName) throw new MeetingNotReadyError();
  try {
    await providerFactory(apiKey).closeRoom(closing.meeting.roomName);
  } catch (error) {
    await meetings.updateOne(
      {
        _id: closing.meeting._id,
        state: "closing",
        closeLeaseId: closing.leaseId,
      },
      {
        $set: { closeLeaseExpiresAt: new Date(0), updatedAt: new Date() },
        $unset: { closeLeaseId: "" },
      },
    );
    throw error;
  }

  const result = await meetings.updateOne(
    {
      _id: closing.meeting._id,
      appointmentId: appointment._id,
      state: "closing",
      closeLeaseId: closing.leaseId,
    },
    {
      $set: { state: "closed", closedAt: new Date(), updatedAt: new Date() },
      $unset: { closeLeaseId: "", closeLeaseExpiresAt: "" },
    },
  );
  if (result.matchedCount !== 1) {
    const current = await findMeeting(db, appointment._id);
    if (current?.state !== "closed") throw new MeetingSetupInProgressError();
  }
}

