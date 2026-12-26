import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId, type Db, type MongoClient } from "mongodb";

import {
  closeConsultationMeeting,
  CONSULTATION_MEETING_COLLECTION,
  getMeetingReadiness,
  joinOnlineConsultationMeeting,
  MeetingNotReadyError,
  MeetingSetupInProgressError,
  startOnlineConsultationMeeting,
} from "../src/lib/consultation-meetings.js";
import type { DailyProviderFactory } from "../src/lib/consultation-meetings.js";
import { DailyProviderError, type DailyProvider, type DailyRoom } from "../src/lib/daily.js";

type TestDocument = Record<string, unknown>;

function sameValue(left: unknown, right: unknown): boolean {
  if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
  return left === right;
}

function matches(document: TestDocument, filter: TestDocument): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return Array.isArray(condition) && condition.some((part) => matches(document, part as TestDocument));
    }

    const actual = document[key];
    if (typeof condition !== "object" || condition === null || condition instanceof Date || condition instanceof ObjectId) {
      return sameValue(actual, condition);
    }

    const operators = condition as TestDocument;
    if ("$in" in operators) {
      return Array.isArray(operators.$in) && operators.$in.some((value) => sameValue(actual, value));
    }
    if ("$lte" in operators) {
      return actual instanceof Date && operators.$lte instanceof Date && actual <= operators.$lte;
    }
    if ("$exists" in operators) {
      return operators.$exists === true ? actual !== undefined : actual === undefined;
    }
    if ("$ne" in operators) return !sameValue(actual, operators.$ne);
    return sameValue(actual, condition);
  });
}

function createMemoryDb() {
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = {
    _id: new ObjectId(),
    patientId,
    doctorUserId,
    mode: "online",
    status: "confirmed",
    lifecycleVersion: 0,
  };
  const meetings = new Map<string, TestDocument>();

  const meetingCollection = {
    createIndex: async () => "appointmentId_1",
    findOne: async (filter: TestDocument) => {
      const current = meetings.get(String(filter.appointmentId));
      return current && matches(current, filter) ? { ...current } : null;
    },
    insertOne: async (document: TestDocument) => {
      const key = String(document.appointmentId);
      if (meetings.has(key)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      meetings.set(key, { ...document });
      return { insertedId: document._id };
    },
    updateOne: async (filter: TestDocument, update: TestDocument) => {
      const current = Array.from(meetings.values()).find((document) => matches(document, filter));
      if (!current) return { matchedCount: 0 };
      Object.assign(current, update.$set);
      if (typeof update.$unset === "object" && update.$unset !== null) {
        for (const key of Object.keys(update.$unset)) delete current[key];
      }
      return { matchedCount: 1 };
    },
  };
  const appointmentCollection = {
    findOne: async (filter: TestDocument) => (matches(appointment, filter) ? { ...appointment } : null),
    updateOne: async (filter: TestDocument, update: TestDocument) => {
      if (!matches(appointment, filter)) return { matchedCount: 0 };
      const mutableAppointment = appointment as TestDocument;
      Object.assign(mutableAppointment, update.$set);
      if (typeof update.$inc === "object" && update.$inc !== null) {
        for (const [key, increment] of Object.entries(update.$inc)) {
          mutableAppointment[key] = Number(mutableAppointment[key] ?? 0) + Number(increment);
        }
      }
      return { matchedCount: 1 };
    },
  };
  const db = {
    collection(name: string) {
      if (name === CONSULTATION_MEETING_COLLECTION) return meetingCollection;
      if (name === "appointments") return appointmentCollection;
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;
  const client = {
    startSession: () => ({
      withTransaction: async <T>(callback: () => Promise<T>) => callback(),
      endSession: async () => {},
    }),
  } as unknown as MongoClient;

  return {
    client,
    db,
    appointment,
    meeting: () => meetings.get(String(appointment._id)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function providerFactory(provider: DailyProvider): DailyProviderFactory {
  return () => provider;
}

test("parallel starts share one provisioning lease and closure waits for room setup", async () => {
  const fixture = createMemoryDb();
  const createStarted = deferred<void>();
  const finishCreate = deferred<void>();
  let roomCreations = 0;
  let tokenRequests = 0;
  let roomClosures = 0;
  const provider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      roomCreations += 1;
      createStarted.resolve();
      await finishCreate.promise;
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      tokenRequests += 1;
      return "mocked-token";
    },
    async closeRoom() {
      roomClosures += 1;
    },
  };
  const factory = providerFactory(provider);
  const starting = startOnlineConsultationMeeting(fixture.client, fixture.db, fixture.appointment, "test-key", factory);

  await createStarted.promise;
  await assert.rejects(
    startOnlineConsultationMeeting(fixture.client, fixture.db, fixture.appointment, "test-key", factory),
    MeetingSetupInProgressError,
  );
  await assert.rejects(
    closeConsultationMeeting(fixture.db, fixture.appointment, "test-key", factory),
    MeetingSetupInProgressError,
  );
  finishCreate.resolve();
  const access = await starting;

  assert.equal(access.token, "mocked-token");
  assert.equal(roomCreations, 1);
  assert.equal(tokenRequests, 1);
  assert.equal(roomClosures, 0);
  assert.equal(fixture.appointment.lifecycleVersion, 1);
});

test("completion tombstone wins against a later room reservation", async () => {
  const fixture = createMemoryDb();
  fixture.appointment.status = "in_progress";
  let roomCreations = 0;
  const provider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      roomCreations += 1;
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      return "mocked-token";
    },
    async closeRoom() {},
  };
  const factory = providerFactory(provider);

  await closeConsultationMeeting(fixture.db, fixture.appointment, undefined, factory);
  assert.equal(fixture.meeting()?.state, "closed");
  await assert.rejects(
    startOnlineConsultationMeeting(fixture.client, fixture.db, fixture.appointment, "test-key", factory),
    MeetingNotReadyError,
  );
  assert.equal(roomCreations, 0);
});

test("a closing state blocks later tokens and room recreation; close failures are retryable", async () => {
  const fixture = createMemoryDb();
  const closeStarted = deferred<void>();
  const finishClose = deferred<void>();
  const tokenStarted = deferred<void>();
  const finishToken = deferred<void>();
  let tokenRequests = 0;
  let roomCreations = 0;
  let roomClosures = 0;
  let failNextClose = false;
  let blockNextToken = false;
  const provider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      roomCreations += 1;
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      tokenRequests += 1;
      if (blockNextToken) {
        blockNextToken = false;
        tokenStarted.resolve();
        await finishToken.promise;
      }
      return "mocked-token";
    },
    async closeRoom() {
      roomClosures += 1;
      if (failNextClose) {
        failNextClose = false;
        throw new DailyProviderError(503);
      }
      closeStarted.resolve();
      await finishClose.promise;
    },
  };
  const factory = providerFactory(provider);
  await startOnlineConsultationMeeting(fixture.client, fixture.db, fixture.appointment, "test-key", factory);

  blockNextToken = true;
  const joining = joinOnlineConsultationMeeting(
    fixture.db,
    fixture.appointment,
    "test-key",
    factory,
  );
  await tokenStarted.promise;
  await assert.rejects(
    closeConsultationMeeting(fixture.db, fixture.appointment, "test-key", factory),
    MeetingSetupInProgressError,
  );
  assert.equal(fixture.meeting()?.state, "ready");
  finishToken.resolve();
  await joining;

  failNextClose = true;
  await assert.rejects(
    closeConsultationMeeting(fixture.db, fixture.appointment, "test-key", factory),
    DailyProviderError,
  );
  assert.equal(fixture.meeting()?.state, "closing");
  await assert.rejects(
    joinOnlineConsultationMeeting(fixture.db, fixture.appointment, "test-key", factory),
    MeetingNotReadyError,
  );
  assert.equal(tokenRequests, 2);

  const closing = closeConsultationMeeting(fixture.db, fixture.appointment, "test-key", factory);
  await closeStarted.promise;
  assert.equal(fixture.meeting()?.state, "closing");
  await assert.rejects(
    startOnlineConsultationMeeting(fixture.client, fixture.db, fixture.appointment, "test-key", factory),
    MeetingNotReadyError,
  );
  finishClose.resolve();
  await closing;
  assert.equal(fixture.meeting()?.state, "closed");
  assert.equal(roomCreations, 1);
  assert.equal(roomClosures, 2);
});

test("missing rooms recover only for active appointments", async () => {
  const activeFixture = createMemoryDb();
  let roomCreations = 0;
  let tokenRequests = 0;
  let returnMissingRoom = false;
  const provider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      roomCreations += 1;
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      tokenRequests += 1;
      if (returnMissingRoom) {
        returnMissingRoom = false;
        throw new DailyProviderError(404);
      }
      return "mocked-token";
    },
    async closeRoom() {},
  };
  const factory = providerFactory(provider);
  await startOnlineConsultationMeeting(activeFixture.client, activeFixture.db, activeFixture.appointment, "test-key", factory);
  returnMissingRoom = true;
  const recovered = await joinOnlineConsultationMeeting(
    activeFixture.db,
    activeFixture.appointment,
    "test-key",
    factory,
  );
  assert.equal(recovered.token, "mocked-token");
  assert.equal(roomCreations, 2);
  assert.equal(tokenRequests, 3);

  const terminalFixture = createMemoryDb();
  let terminalRoomCreations = 0;
  let terminalizeDuringTokenRequest = false;
  const terminalProvider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      terminalRoomCreations += 1;
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      if (terminalizeDuringTokenRequest) {
        terminalFixture.appointment.status = "completed";
        throw new DailyProviderError(404);
      }
      return "mocked-token";
    },
    async closeRoom() {},
  };
  const terminalFactory = providerFactory(terminalProvider);
  await startOnlineConsultationMeeting(
    terminalFixture.client,
    terminalFixture.db,
    terminalFixture.appointment,
    "test-key",
    terminalFactory,
  );
  terminalizeDuringTokenRequest = true;
  await assert.rejects(
    joinOnlineConsultationMeeting(
      terminalFixture.db,
      terminalFixture.appointment,
      "test-key",
      terminalFactory,
    ),
    MeetingNotReadyError,
  );
  assert.equal(terminalRoomCreations, 1);
});

test("waiting room readiness reflects real meeting state and never exposes room access", async () => {
  const fixture = createMemoryDb();

  // Meeting শুরু হয়নি — not_started।
  assert.equal(await getMeetingReadiness(fixture.db, fixture.appointment), "not_started");

  // In-person appointment — সবসময় not_started (video নেই)।
  assert.equal(
    await getMeetingReadiness(fixture.db, { ...fixture.appointment, mode: "in_person" }),
    "not_started",
  );

  // Pending appointment — এখনো meeting নেই।
  assert.equal(
    await getMeetingReadiness(fixture.db, { ...fixture.appointment, status: "pending" }),
    "not_started",
  );

  // Doctor meeting শুরু করলে ready।
  const provider: DailyProvider = {
    async createPrivateRoom(name): Promise<DailyRoom> {
      return { name, url: `https://demo.daily.co/${name}` };
    },
    async createMeetingToken() {
      return "mocked-token";
    },
    async closeRoom() {},
  };
  await startOnlineConsultationMeeting(
    fixture.client,
    fixture.db,
    fixture.appointment,
    "test-key",
    providerFactory(provider),
  );
  assert.equal(await getMeetingReadiness(fixture.db, fixture.appointment), "ready");

  // Meeting বন্ধ হলে closed।
  await closeConsultationMeeting(
    fixture.db,
    fixture.appointment,
    "test-key",
    providerFactory(provider),
  );
  assert.equal(await getMeetingReadiness(fixture.db, fixture.appointment), "closed");
});
