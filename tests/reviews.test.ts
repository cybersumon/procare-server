import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId, type Db } from "mongodb";

import app from "../src/index.js";
import {
  getPublicDoctorSort,
  publicDoctorAccountEligibilityStages,
  publicDoctorReviewStatsStages,
} from "../src/lib/doctor-verification.js";
import {
  DuplicateAppointmentReviewError,
  publicReviewQuerySchema,
  reviewSubmissionSchema,
  serializePublicReview,
  submitAppointmentReview,
} from "../src/lib/reviews.js";

type TestDocument = Record<string, unknown>;

function createMemoryDb(status = "completed") {
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const doctorId = new ObjectId();
  const appointmentId = new ObjectId();
  const appointments = new Map<string, TestDocument>([
    [
      String(appointmentId),
      { _id: appointmentId, patientId, doctorId, status },
    ],
  ]);
  const reviews = new Map<string, TestDocument>();

  const appointmentCollection = {
    findOne: async (filter: TestDocument) => {
      const appointment = appointments.get(String(filter._id));
      return appointment ? { ...appointment } : null;
    },
  };
  const reviewCollection = {
    createIndex: async () => "review_index",
    insertOne: async (review: TestDocument) => {
      const key = String(review.appointmentId);
      if (reviews.has(key)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      const inserted = { _id: new ObjectId(), ...review };
      reviews.set(key, inserted);
      return { insertedId: inserted._id };
    },
  };
  const db = {
    collection(name: string) {
      if (name === "appointments") return appointmentCollection;
      if (name === "reviews") return reviewCollection;
      throw new Error(`Unexpected collection: ${name}`);
    },
  } as unknown as Db;

  return { db, patientId, otherPatientId, doctorId, appointmentId, reviews };
}

test("review payload accepts only integer ratings 1-5 and bounded feedback", () => {
  assert.equal(reviewSubmissionSchema.safeParse({ rating: 5, feedback: "Clear and helpful visit." }).success, true);
  for (const rating of [0, 6, 2.5, "5"]) {
    assert.equal(reviewSubmissionSchema.safeParse({ rating, feedback: "Helpful visit." }).success, false);
  }
  assert.equal(reviewSubmissionSchema.safeParse({ rating: 4, feedback: "  " }).success, false);
  assert.equal(
    reviewSubmissionSchema.safeParse({ rating: 4, feedback: "Helpful visit.", patientId: String(new ObjectId()) }).success,
    false,
  );
  assert.equal(publicReviewQuerySchema.safeParse({ page: "1", limit: "50" }).success, true);
  assert.equal(publicReviewQuerySchema.safeParse({ limit: "51" }).success, false);
});

test("only the owning patient can review a completed appointment and doctor identity is derived", async () => {
  const fixture = createMemoryDb();
  const input = reviewSubmissionSchema.parse({ rating: 5, feedback: "Clear and helpful visit." });

  await assert.rejects(
    submitAppointmentReview(fixture.db, fixture.appointmentId, fixture.otherPatientId, input),
    { name: "ReviewAppointmentNotOwnedError" },
  );

  const review = await submitAppointmentReview(fixture.db, fixture.appointmentId, fixture.patientId, input);
  assert.equal(review.rating, 5);
  assert.equal(fixture.reviews.get(String(fixture.appointmentId))?.doctorId, fixture.doctorId);
  assert.equal(fixture.reviews.get(String(fixture.appointmentId))?.patientId, fixture.patientId);
});

test("reviews require a completed appointment and reject concurrent duplicates", async () => {
  const incompleteFixture = createMemoryDb("in_progress");
  const input = reviewSubmissionSchema.parse({ rating: 4, feedback: "Good consultation." });
  await assert.rejects(
    submitAppointmentReview(
      incompleteFixture.db,
      incompleteFixture.appointmentId,
      incompleteFixture.patientId,
      input,
    ),
    { name: "ReviewAppointmentIncompleteError" },
  );

  const fixture = createMemoryDb();
  const attempts = await Promise.allSettled([
    submitAppointmentReview(fixture.db, fixture.appointmentId, fixture.patientId, input),
    submitAppointmentReview(fixture.db, fixture.appointmentId, fixture.patientId, input),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  const rejected = attempts.find((attempt) => attempt.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(rejected.reason instanceof DuplicateAppointmentReviewError);
  assert.equal(fixture.reviews.size, 1);
});

test("doctor rating and featured ordering use review data; unreviewed rating stays null", () => {
  const [lookup, summary] = publicDoctorReviewStatsStages();
  assert.deepEqual(lookup, {
    $lookup: {
      from: "reviews",
      localField: "_id",
      foreignField: "doctorId",
      as: "_publicReviews",
    },
  });
  assert.deepEqual(summary, {
    $addFields: {
      averageRating: {
        $cond: [
          { $gt: [{ $size: "$_publicReviews" }, 0] },
          { $avg: "$_publicReviews.rating" },
          null,
        ],
      },
      reviewCount: { $size: "$_publicReviews" },
    },
  });
  assert.deepEqual(getPublicDoctorSort("rating_desc"), {
    averageRating: -1,
    reviewCount: -1,
    _id: -1,
  });

  const eligibility = publicDoctorAccountEligibilityStages();
  assert.deepEqual(eligibility[2]?.$match, {
    "account.role": { $in: ["doctor", "operator"] },
    $or: [
      { "account.accountStatus": "active" },
      { "account.accountStatus": { $exists: false } },
    ],
  });
});

test("public review serialization excludes patient and clinical fields", () => {
  const publicReview = serializePublicReview({
    _id: new ObjectId(),
    rating: 5,
    feedback: "Helpful consultation.",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    appointmentId: new ObjectId(),
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    symptoms: ["private symptom"],
    prescriptions: [{ name: "private medicine" }],
    notes: "private clinical note",
  });
  assert.deepEqual(Object.keys(publicReview).sort(), ["createdAt", "feedback", "id", "rating"]);
});

test("review submission endpoint requires authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/appointments/${new ObjectId()}/review`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 5, feedback: "Helpful visit." }),
    },
  );
  assert.equal(response.status, 401);
});
