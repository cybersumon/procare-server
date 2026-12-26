import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  buildPublicDoctorPipelines,
  buildPublicDoctorMatch,
  canSubmitApplication,
  canToggleBadge,
  canTransitionVerificationStatus,
  doctorApplicationSchema,
  doctorBadgeSchema,
  doctorProfileUpdateSchema,
  doctorReviewSchema,
  getPublicDoctorSort,
  getPublicDoctorTotal,
  publicDoctorAccountEligibilityStages,
  publicDoctorProjection,
  publicDoctorQuerySchema,
} from "../src/lib/doctor-verification.js";

test("doctor application and review schemas enforce strict validation", () => {
  const validPayload = {
    specialty: "Cardiology",
    clinic: "ProCare Heart Center",
    city: "Dhaka",
    qualifications: "MBBS, FCPS",
    registrationNumber: "BMDC-90001",
    consultationFee: 1200,
    credentialDocument: {
      label: "BMDC Certificate",
      reference: "private/credentials/bmdc-90001.pdf",
    },
  };

  assert.equal(doctorApplicationSchema.safeParse(validPayload).success, true);
  assert.equal(doctorApplicationSchema.safeParse({ ...validPayload, role: "admin" }).success, false);
  assert.equal(doctorApplicationSchema.safeParse({ ...validPayload, verificationStatus: "approved" }).success, false);
  assert.equal(doctorApplicationSchema.safeParse({ ...validPayload, consultationFee: 50 }).success, false);

  assert.equal(doctorReviewSchema.safeParse({ action: "approve" }).success, true);
  assert.equal(doctorReviewSchema.safeParse({ action: "reject" }).success, false);
  assert.equal(doctorReviewSchema.safeParse({ action: "reject", rejectionReason: "Incomplete document" }).success, true);
  assert.equal(doctorBadgeSchema.safeParse({ verifiedBadge: true }).success, true);

  assert.equal(doctorProfileUpdateSchema.safeParse({ bio: "Cardiology specialist", consultationFee: 1400 }).success, true);
  assert.equal(doctorProfileUpdateSchema.safeParse({}).success, false);
  assert.equal(doctorProfileUpdateSchema.safeParse({ verificationStatus: "approved" }).success, false);
  assert.equal(doctorProfileUpdateSchema.safeParse({ verifiedBadge: true }).success, false);
  assert.equal(doctorProfileUpdateSchema.safeParse({ role: "admin" }).success, false);
  assert.equal(doctorProfileUpdateSchema.safeParse({ registrationNumber: "BMDC-NEW" }).success, false);
  assert.equal(doctorProfileUpdateSchema.safeParse({ specialty: "Neurology" }).success, false);
});

test("doctor verification transitions and eligibility policies", () => {
  assert.equal(canSubmitApplication(undefined), true);
  assert.equal(canSubmitApplication("rejected"), true);
  assert.equal(canSubmitApplication("pending"), false);
  assert.equal(canSubmitApplication("approved"), false);

  assert.equal(canTransitionVerificationStatus("pending", "approve"), true);
  assert.equal(canTransitionVerificationStatus("pending", "reject"), true);
  assert.equal(canTransitionVerificationStatus("approved", "reject"), false);
  assert.equal(canTransitionVerificationStatus("rejected", "approve"), false);

  assert.equal(canToggleBadge("approved"), true);
  assert.equal(canToggleBadge("pending"), false);
  assert.equal(canToggleBadge("rejected"), false);

  const query = publicDoctorQuerySchema.parse({
    department: "Cardiology",
    location: "Dhaka",
    condition: "Chest pain",
    minFee: "500",
    maxFee: "1500",
    sort: "rating_desc",
  });
  const match = buildPublicDoctorMatch(query);
  assert.equal(match.verificationStatus, "approved");
  assert.equal(match.verifiedBadge, true);
  const clauses = match.$and as Record<string, unknown>[];
  assert.ok(clauses.some((clause) => "specialty" in clause));
  assert.ok(clauses.some((clause) => "city" in clause));
  assert.ok(clauses.some((clause) => "$or" in clause));
  assert.equal(publicDoctorQuerySchema.safeParse({ minFee: "2000", maxFee: "500" }).success, false);
  assert.equal("credentialDocument" in publicDoctorProjection, false);
  assert.equal("rejectionReason" in publicDoctorProjection, false);
});

test("doctor discovery ANDs all filters, escapes user text, and shares page/count criteria", () => {
  const parsed = publicDoctorQuerySchema.safeParse({
    name: "Dr. A.*",
    search: "heart+",
    specialty: "Cardiology",
    department: "Pediatrics",
    city: "Dhaka",
    location: "Chattogram",
    condition: "C++",
    minFee: "500",
    maxFee: "1500",
    sort: "fee_asc",
    page: "2",
    limit: "6",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;

  const match = buildPublicDoctorMatch(parsed.data);
  assert.equal(match.verificationStatus, "approved");
  assert.equal(match.verifiedBadge, true);
  assert.deepEqual(match.consultationFee, { $gte: 500, $lte: 1500 });
  const clauses = match.$and as Record<string, unknown>[];
  assert.equal(clauses.length, 7);
  assert.deepEqual(clauses[0], { name: { $regex: "Dr\\. A\\.\\*", $options: "i" } });
  assert.deepEqual(clauses[1], { specialty: { $regex: "^Cardiology$", $options: "i" } });
  assert.deepEqual(clauses[2], { specialty: { $regex: "^Pediatrics$", $options: "i" } });
  assert.deepEqual(clauses[3], { city: { $regex: "^Dhaka$", $options: "i" } });
  assert.deepEqual(clauses[4], { city: { $regex: "^Chattogram$", $options: "i" } });
  assert.deepEqual(clauses[5], {
    $or: [
      { conditionsTreated: { $regex: "C\\+\\+", $options: "i" } },
      { specialty: { $regex: "C\\+\\+", $options: "i" } },
      { bio: { $regex: "C\\+\\+", $options: "i" } },
      { qualifications: { $regex: "C\\+\\+", $options: "i" } },
    ],
  });
  assert.deepEqual(clauses[6], {
    $or: [
      { name: { $regex: "heart\\+", $options: "i" } },
      { specialty: { $regex: "heart\\+", $options: "i" } },
      { clinic: { $regex: "heart\\+", $options: "i" } },
      { city: { $regex: "heart\\+", $options: "i" } },
      { qualifications: { $regex: "heart\\+", $options: "i" } },
      { conditionsTreated: { $regex: "heart\\+", $options: "i" } },
    ],
  });

  const pipelines = buildPublicDoctorPipelines(parsed.data);
  assert.deepEqual(pipelines.data.slice(0, 2), pipelines.count.slice(0, 2));
  assert.deepEqual(pipelines.data.find((stage) => "$sort" in stage), {
    $sort: { consultationFee: 1, _id: -1 },
  });
  assert.deepEqual(pipelines.data.find((stage) => "$skip" in stage), { $skip: 6 });
  assert.deepEqual(pipelines.data.find((stage) => "$limit" in stage), { $limit: 6 });
  assert.deepEqual(pipelines.count[pipelines.count.length - 1], { $count: "total" });
});

test("doctor discovery supports experience and availability filters without inventing data", () => {
  // minExperience — experienceYears >= মান; না থাকলে doctor বাদ পড়ে।
  const withExperience = publicDoctorQuerySchema.parse({ minExperience: "10" });
  const experienceMatch = buildPublicDoctorMatch(withExperience);
  assert.deepEqual(experienceMatch.experienceYears, { $gte: 10 });

  // minExperience সীমার বাইরে প্রত্যাখ্যাত।
  assert.equal(publicDoctorQuerySchema.safeParse({ minExperience: "-1" }).success, false);
  assert.equal(publicDoctorQuerySchema.safeParse({ minExperience: "71" }).success, false);

  // availability — শুধু অনুমোদিত মান।
  assert.equal(publicDoctorQuerySchema.safeParse({ availability: "any" }).success, true);
  assert.equal(publicDoctorQuerySchema.safeParse({ availability: "online" }).success, true);
  assert.equal(publicDoctorQuerySchema.safeParse({ availability: "in_person" }).success, true);
  assert.equal(publicDoctorQuerySchema.safeParse({ availability: "telepathy" }).success, false);

  // availability summary সবসময় হিসাব হয় — card-এ প্রকৃত next slot দেখানোর জন্য।
  const withoutAvailability = buildPublicDoctorPipelines(publicDoctorQuerySchema.parse({}));
  const summaryLookup = withoutAvailability.data.find(
    (stage) => "$lookup" in stage && stage.$lookup?.from === "schedules",
  );
  assert.ok(summaryLookup, "availability summary lookup must always exist");
  const summaryPipeline = summaryLookup.$lookup.pipeline as Record<string, unknown>[];
  assert.ok(summaryPipeline.some((stage) => "$unwind" in stage));
  assert.ok(
    summaryPipeline.some(
      (stage) =>
        "$match" in stage &&
        typeof (stage.$match as Record<string, unknown>)["slots.startAt"] === "object",
    ),
  );
  // availability ফিল্টার না থাকলে কোনো filter stage যোগ হয় না।
  assert.equal(
    withoutAvailability.data.some(
      (stage) => "$match" in stage && "nextAvailableAt" in (stage.$match as Record<string, unknown>),
    ),
    false,
  );

  // availability ফিল্টার থাকলে summary-এর ফলাফলের উপর filter stage যোগ হয়।
  const now = new Date("2026-12-26T00:00:00.000Z");
  const withAvailability = buildPublicDoctorPipelines(
    publicDoctorQuerySchema.parse({ availability: "online" }),
    now,
  );
  assert.ok(
    withAvailability.data.some(
      (stage) =>
        "$match" in stage &&
        JSON.stringify((stage.$match as Record<string, unknown>).availableModes) ===
          JSON.stringify("online"),
    ),
  );
  // `any` — যেকোনো mode-এ আসন্ন slot থাকলেই যথেষ্ট।
  const withAny = buildPublicDoctorPipelines(
    publicDoctorQuerySchema.parse({ availability: "any" }),
    now,
  );
  assert.ok(
    withAny.data.some(
      (stage) =>
        "$match" in stage &&
        JSON.stringify((stage.$match as Record<string, unknown>).nextAvailableAt) ===
          JSON.stringify({ $ne: null }),
    ),
  );
  // count pipeline-এও একই availability stage থাকে, যাতে total সঠিক হয়।
  assert.equal(
    withAvailability.count.some((stage) => "$lookup" in stage && stage.$lookup?.from === "schedules"),
    true,
  );
});

test("doctor discovery validates pagination, allowlists sorting, filters ineligible doctors, and handles empty totals", () => {
  assert.deepEqual(publicDoctorQuerySchema.parse({}), {
    page: 1,
    limit: 12,
    sort: "newest",
  });
  assert.equal(publicDoctorQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(publicDoctorQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(publicDoctorQuerySchema.safeParse({ sort: "$where" }).success, false);
  assert.equal(publicDoctorQuerySchema.safeParse({ name: { $ne: "" } }).success, false);

  assert.deepEqual(getPublicDoctorSort("rating_desc"), {
    averageRating: -1,
    reviewCount: -1,
    _id: -1,
  });
  assert.deepEqual(getPublicDoctorSort("fee_desc"), {
    consultationFee: -1,
    _id: -1,
  });

  const eligibilityStages = publicDoctorAccountEligibilityStages();
  assert.deepEqual(eligibilityStages[2]?.$match, {
    "account.role": { $in: ["doctor", "operator"] },
    $or: [
      { "account.accountStatus": "active" },
      { "account.accountStatus": { $exists: false } },
    ],
  });
  assert.equal(getPublicDoctorTotal([]), 0);
  assert.equal(getPublicDoctorTotal([{ total: 0 }]), 0);
  assert.equal(getPublicDoctorTotal([{ total: 4 }]), 4);
});

test("protected doctor and admin verification endpoints require authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/doctors/me/application", "GET"],
    ["/api/doctors/me/profile", "PATCH"],
    ["/api/doctors/apply", "POST"],
    ["/api/admin/doctor-applications", "GET"],
    ["/api/admin/doctor-applications/507f1f77bcf86cd799439011", "GET"],
    ["/api/admin/doctor-applications/507f1f77bcf86cd799439011/review", "PATCH"],
    ["/api/admin/doctors/507f1f77bcf86cd799439011/badge", "PATCH"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
  }
});
