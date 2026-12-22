import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId, type Db, type MongoClient } from "mongodb";

import app from "../src/index.js";
import {
  aiTriageRequestSchema,
  containsObviousPersonalIdentifiers,
  createEmergencyTriageResponse,
  createRoutineTriageResponse,
  detectUrgentSignals,
  GeminiTriageProviderError,
  getActiveTriageDepartments,
  getTriageSpecialists,
  matchActiveTriageDepartment,
  requestGeminiTriage,
  triageSymptoms,
  type ActiveTriageDepartment,
} from "../src/lib/ai-triage.js";
import {
  AI_TRIAGE_QUOTA_COLLECTION,
  reserveAiTriageQuota,
} from "../src/lib/ai-triage-quotas.js";
import type { GeminiConfig } from "../src/config/env.js";

const departments: ActiveTriageDepartment[] = [
  { specialty: "Cardiology", conditionKeywords: ["heart concerns"] },
];

const routineGuidance = {
  symptomCategory: "pain",
  clarificationTopic: "duration",
  suggestedDepartment: "Cardiology",
};

const providerConfig: GeminiConfig = {
  apiKey: "synthetic-test-key",
  model: "gemini-3.8-flash",
  timeoutMs: 1200,
  patientDailyLimit: 5,
  globalDailyLimit: 30,
};

interface MockDatabaseSeed {
  departments?: Array<Record<string, unknown>>;
  doctors?: Array<Record<string, unknown>>;
  schedules?: Array<Record<string, unknown>>;
}

function createMockDb(seed: MockDatabaseSeed = {}) {
  const aggregateCalls: unknown[][] = [];
  const db = {
    collection(name: string) {
      return {
        createIndex: async () => "mock-index",
        find(filter: Record<string, unknown>) {
          let rows: Array<Record<string, unknown>> = [];
          if (name === "departments") {
            rows = (seed.departments ?? []).filter((row) => row.active === filter.active);
          } else if (name === "schedules") {
            const doctorId = filter.doctorId;
            rows = (seed.schedules ?? []).filter((row) =>
              row.doctorId instanceof ObjectId &&
              doctorId instanceof ObjectId &&
              row.doctorId.equals(doctorId),
            );
          }

          const cursor = {
            sort() {
              return this;
            },
            project() {
              return this;
            },
            toArray: async () => rows,
          };
          return cursor;
        },
        aggregate(pipeline: unknown[]) {
          aggregateCalls.push(pipeline);
          return { toArray: async () => seed.doctors ?? [] };
        },
      };
    },
  } as unknown as Db;

  return { db, aggregateCalls };
}

function responseFetcher(output: unknown, status = 200): typeof fetch {
  return async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: JSON.stringify(output) }] },
          },
        ],
      }),
      { status, headers: { "Content-Type": "application/json" } },
    );
}

function makeDoctor(id = new ObjectId().toHexString()): Record<string, unknown> {
  return {
    id,
    name: "Dr Example",
    specialty: "Cardiology",
    clinic: "ProCare Clinic",
    city: "Dhaka",
    consultationFee: 1200,
    averageRating: 4.5,
    reviewCount: 2,
  };
}

function makeSlot(
  slotId: string,
  state: string,
  startAt: Date,
  expiresAt?: Date,
): Record<string, unknown> {
  return {
    slotId,
    start: "10:00",
    end: "10:30",
    startAt,
    endAt: new Date(startAt.getTime() + 30 * 60 * 1000),
    fee: 1000,
    mode: "online",
    state,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function createMockQuotaStore() {
  const records = new Map<string, Record<string, unknown>>();
  let transactionTail: Promise<void> = Promise.resolve();
  const db = {
    collection(name: string) {
      assert.equal(name, AI_TRIAGE_QUOTA_COLLECTION);
      return {
        createIndex: async () => "expiresAt_1",
        updateOne: async (
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          options?: { upsert?: boolean },
        ) => {
          const id = String(filter._id);
          const existing = records.get(id);
          const countCondition = filter.count as { $lt?: number } | undefined;
          if (countCondition) {
            if (
              !existing ||
              typeof existing.count !== "number" ||
              typeof countCondition.$lt !== "number" ||
              existing.count >= countCondition.$lt
            ) {
              return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
            }

            const increment = update.$inc as { count?: number } | undefined;
            const fields = update.$set as Record<string, unknown> | undefined;
            existing.count += increment?.count ?? 0;
            Object.assign(existing, fields);
            return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
          }

          if (!existing && options?.upsert) {
            const initial = update.$setOnInsert as Record<string, unknown>;
            records.set(id, { _id: id, ...initial });
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          return { matchedCount: existing ? 1 : 0, modifiedCount: 0, upsertedCount: 0 };
        },
      };
    },
  } as unknown as Db;

  const client = {
    startSession() {
      return {
        async withTransaction<T>(operation: () => Promise<T>): Promise<T> {
          const previous = transactionTail;
          let release = () => {};
          transactionTail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
          const snapshot = new Map(
            [...records.entries()].map(([key, value]) => [key, { ...value }]),
          );
          try {
            return await operation();
          } catch (error) {
            records.clear();
            for (const [key, value] of snapshot) records.set(key, value);
            throw error;
          } finally {
            release();
          }
        },
        async endSession() {},
      };
    },
  } as unknown as MongoClient;

  return { client, db, records };
}

test("AI triage input is strict and bounded", () => {
  assert.equal(
    aiTriageRequestSchema.safeParse({
      symptoms: "Mild headache for one day.",
      demoDataConsent: true,
    }).success,
    true,
  );
  assert.equal(
    aiTriageRequestSchema.safeParse({ symptoms: "Mild headache for one day." }).success,
    true,
  );
  assert.equal(aiTriageRequestSchema.safeParse({ symptoms: "pain" }).success, false);
  assert.equal(aiTriageRequestSchema.safeParse({ symptoms: "x".repeat(1201) }).success, false);
  assert.equal(
    aiTriageRequestSchema.safeParse({ symptoms: "Headache today.", patientId: "private-id" }).success,
    false,
  );
});

test("Gemini request uses the verified contract and sends only symptoms and active department names", async () => {
  let requestUrl = "";
  let requestHeaders = new Headers();
  let requestBody: Record<string, unknown> = {};
  let requestSignal: AbortSignal | undefined;
  let timeoutMilliseconds = 0;
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (milliseconds: number) => {
    timeoutMilliseconds = milliseconds;
    return new AbortController().signal;
  };
  const fetcher: typeof fetch = async (input, init) => {
    requestUrl = String(input);
    requestHeaders = new Headers(init?.headers);
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requestSignal = init?.signal ?? undefined;
    return responseFetcher(routineGuidance)(input, init);
  };

  try {
    const result = await requestGeminiTriage(
      "Occasional discomfort after exercise.",
      departments,
      providerConfig,
      fetcher,
    );
    assert.equal(result.clarificationTopic, "duration");
    assert.equal(result.symptomCategory, "pain");
  } finally {
    AbortSignal.timeout = originalTimeout;
  }

  assert.match(requestUrl, /models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(requestHeaders.get("x-goog-api-key"), "synthetic-test-key");
  assert.equal(new URL(requestUrl).searchParams.has("key"), false);
  assert.equal(timeoutMilliseconds, providerConfig.timeoutMs);
  assert.ok(requestSignal instanceof AbortSignal);
  assert.deepEqual(requestBody.generationConfig, {
    responseMimeType: "application/json",
    maxOutputTokens: 512,
    temperature: 0.2,
  });
  const contents = requestBody.contents as Array<{ parts: Array<{ text: string }> }>;
  const sentInput = JSON.parse(contents[0]?.parts[0]?.text ?? "{}") as Record<string, unknown>;
  assert.deepEqual(sentInput, {
    activeDepartmentNames: ["Cardiology"],
    reportedSymptoms: "Occasional discomfort after exercise.",
  });
  assert.equal("userId" in sentInput, false);
  assert.equal("medicalRecords" in sentInput, false);
});

test("urgent signals bypass routine provider guidance and never invent emergency contacts", async () => {
  let providerCalled = false;
  assert.equal(detectUrgentSignals("I have severe chest pain and trouble breathing."), true);

  const urgent = await triageSymptoms(
    {} as Db,
    "I have severe chest pain.",
    { ...providerConfig, apiKey: undefined },
    async () => {
      providerCalled = true;
      throw new Error("Provider must not be called for urgent signals.");
    },
  );

  assert.equal(providerCalled, false);
  assert.equal(urgent.emergency, true);
  assert.equal(urgent.specialists.length, 0);
  assert.equal(urgent.manualSpecialistSearch.available, false);
  assert.match(urgent.nextSteps[0] ?? "", /routine booking-এর জন্য অপেক্ষা করবেন না/);
  assert.equal(/\b\d{3,}\b/.test(urgent.nextSteps.join(" ")), false);
  assert.equal(createEmergencyTriageResponse().emergency, true);
  assert.match(urgent.disclaimer, /মিস করতে পারে/);
});

test("obvious identifiers are rejected while the notice states the detector is incomplete", () => {
  assert.equal(containsObviousPersonalIdentifiers("Email: person@example.com"), true);
  assert.equal(containsObviousPersonalIdentifiers("আমার নম্বর ০১৭১২৩৪৫৬৭৮"), true);
  assert.equal(containsObviousPersonalIdentifiers("NID 1234567890"), true);
  assert.equal(containsObviousPersonalIdentifiers("Mild headache for one day."), false);
  assert.match(createEmergencyTriageResponse().privacyNotice, /সব নাম\/পরিচয় ধরতে পারে না/);
});

test("active department matching rejects invalid model suggestions", () => {
  assert.equal(matchActiveTriageDepartment(departments, "cardiology")?.specialty, "Cardiology");
  assert.equal(matchActiveTriageDepartment(departments, "unknown specialty"), null);

  const result = createRoutineTriageResponse(
    { ...routineGuidance, suggestedDepartment: "Imaginary Department" },
    null,
    [],
  );
  assert.equal(result.suggestedDepartment, null);
  assert.match(result.departmentReason, /সক্রিয় বিভাগের সঙ্গে মেলেনি/);
  assert.equal(result.specialists.length, 0);
  assert.equal(result.manualSpecialistSearch.available, true);
  assert.equal(result.summary, "আপনার বর্ণনায় ব্যথার উপসর্গের কথা আছে।");
  assert.equal(result.clarificationQuestion, "উপসর্গটি কতদিন ধরে হচ্ছে?");
  assert.equal(result.nextSteps.some((step) => step.includes("qualified clinician")), false);
});

test("free-form model advice is rejected and untrusted department text is never returned", async () => {
  await assert.rejects(
    requestGeminiTriage(
      "Mild headache today.",
      departments,
      providerConfig,
      responseFetcher({
        ...routineGuidance,
        summary: "Take this medicine to cure the problem.",
      }),
    ),
    GeminiTriageProviderError,
  );

  const untrustedSuggestion = "Take 10 mg to cure this.";
  const classification = await requestGeminiTriage(
    "Mild headache today.",
    departments,
    providerConfig,
    responseFetcher({
      ...routineGuidance,
      suggestedDepartment: untrustedSuggestion,
    }),
  );
  const response = createRoutineTriageResponse(
    classification,
    matchActiveTriageDepartment(departments, classification.suggestedDepartment),
    [],
  );
  assert.equal(JSON.stringify(response).includes(untrustedSuggestion), false);
  assert.equal(response.suggestedDepartment, null);
});

test("no specialist or available slot returns an honest empty state and manual search", async () => {
  const noDoctorsDb = createMockDb({
    departments: [{ specialty: "Cardiology", conditionKeywords: [], active: true }],
    doctors: [],
  });
  const departmentsFromDb = await getActiveTriageDepartments(noDoctorsDb.db);
  assert.equal(departmentsFromDb.length, 1);
  const noDoctorsResult = await triageSymptoms(
    noDoctorsDb.db,
    "Occasional discomfort after exercise.",
    providerConfig,
    responseFetcher(routineGuidance),
  );
  assert.equal(noDoctorsResult.specialists.length, 0);
  assert.equal(noDoctorsResult.manualSpecialistSearch.available, true);

  const doctor = makeDoctor();
  const now = new Date("2026-12-22T00:00:00.000Z");
  const noSlotsDb = createMockDb({
    doctors: [doctor],
    schedules: [{
      doctorId: new ObjectId(String(doctor.id)),
      localDate: "2026-12-23",
      slots: [makeSlot("booked-slot", "booked", new Date(now.getTime() + 3_600_000))],
    }],
  });
  const noSlots = await getTriageSpecialists(noSlotsDb.db, departments[0]!, now);
  assert.deepEqual(noSlots, []);
});

test("specialist cards use only verified database fields and exclude booked or held slots", async () => {
  const doctor = makeDoctor();
  const now = new Date("2026-12-22T00:00:00.000Z");
  const future = new Date(now.getTime() + 3_600_000);
  const db = createMockDb({
    doctors: [doctor],
    schedules: [{
      doctorId: new ObjectId(String(doctor.id)),
      localDate: "2026-12-23",
      slots: [
        makeSlot("available-1", "available", future),
        makeSlot("booked-1", "booked", new Date(future.getTime() + 3_600_000)),
        makeSlot("held-1", "held", new Date(future.getTime() + 7_200_000), new Date(now.getTime() + 1000)),
        makeSlot("expired-hold", "held", new Date(future.getTime() + 10_800_000), new Date(now.getTime() - 1000)),
        makeSlot("past-slot", "available", new Date(now.getTime() - 1000)),
      ],
    }],
  });

  const results = await getTriageSpecialists(db.db, departments[0]!, now);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.id, doctor.id);
  assert.equal(results[0]?.consultationFee, 1200);
  assert.equal(results[0]?.averageRating, 4.5);
  assert.deepEqual(
    results[0]?.availableSlots.map((slot) => slot.slotId),
    ["available-1", "expired-hold"],
  );
  assert.ok(db.aggregateCalls.length > 0);
});

test("Gemini rate limits, malformed output, missing keys, and hallucinated doctor data fail safely", async () => {
  await assert.rejects(
    requestGeminiTriage("Mild headache today.", departments, { ...providerConfig, apiKey: undefined }),
    GeminiTriageProviderError,
  );
  await assert.rejects(
    requestGeminiTriage("Mild headache today.", departments, providerConfig, async () =>
      new Response("rate limited", { status: 429 }),
    ),
    GeminiTriageProviderError,
  );
  await assert.rejects(
    requestGeminiTriage("Mild headache today.", departments, providerConfig, async () =>
      new Response(JSON.stringify({ candidates: [] }), { status: 200 }),
    ),
    GeminiTriageProviderError,
  );
  await assert.rejects(
    requestGeminiTriage(
      "Mild headache today.",
      departments,
      providerConfig,
      responseFetcher({ ...routineGuidance, doctorId: "507f1f77bcf86cd799439011" }),
    ),
    GeminiTriageProviderError,
  );
  await assert.rejects(
    requestGeminiTriage(
      "Mild headache today.",
      departments,
      providerConfig,
      responseFetcher({
        ...routineGuidance,
        summary: "You may have a specific disease.",
        nextSteps: ["Take 10 mg of a medicine."],
      }),
    ),
    GeminiTriageProviderError,
  );
});

test("Mongo-backed daily quotas enforce patient limits concurrently and roll back denied reservations", async () => {
  const store = createMockQuotaStore();
  const now = new Date("2026-12-22T12:00:00.000Z");
  const requests = await Promise.all(
    Array.from({ length: 12 }, () =>
      reserveAiTriageQuota(store.client, store.db, "patient-a", providerConfig, now),
    ),
  );

  assert.equal(requests.filter(Boolean).length, 5);
  const counters = [...store.records.values()];
  assert.equal(counters.find((record) => record.scope === "global")?.count, 5);
  assert.equal(counters.find((record) => record.scope === "patient")?.count, 5);

  const anotherPatientAllowed = await reserveAiTriageQuota(
    store.client,
    store.db,
    "patient-b",
    providerConfig,
    now,
  );
  assert.equal(anotherPatientAllowed, true);
  assert.equal(counters.find((record) => record.scope === "global")?.count, 6);
});

test("Mongo-backed global daily quota is atomic across concurrent patients", async () => {
  const store = createMockQuotaStore();
  const now = new Date("2026-12-22T12:00:00.000Z");
  const requests = await Promise.all(
    Array.from({ length: 35 }, (_, index) =>
      reserveAiTriageQuota(
        store.client,
        store.db,
        `patient-${index}`,
        providerConfig,
        now,
      ),
    ),
  );

  assert.equal(requests.filter(Boolean).length, 30);
  assert.equal(
    [...store.records.values()].find((record) => record.scope === "global")?.count,
    30,
  );
});

test("POST /api/ai/triage requires an authenticated user and disables caching", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/api/ai/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symptoms: "Mild headache for one day." }),
  });

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});
