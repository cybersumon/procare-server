import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  buildInstantAppointmentDocument,
  canTransitionInstantRequest,
  computeQueuePosition,
  DEFAULT_INSTANT_CAPACITY,
  generateInstantReference,
  INSTANT_APPOINTMENT_HOLD_MS,
  instantAvailabilitySchema,
  instantRequestCancelSchema,
  instantRequestCreateSchema,
  instantRequestDecisionSchema,
  isDoctorAcceptingInstant,
  isDoctorInstantEligible,
  isInstantRequestExpired,
  serializeInstantRequest,
} from "../src/lib/instant-consultations.js";

test("instant consultation eligibility requires approved, verified and active doctor", () => {
  const eligible = {
    verificationStatus: "approved",
    verifiedBadge: true,
    accountStatus: "active",
  };
  assert.equal(isDoctorInstantEligible(eligible), true);
  // accountStatus না থাকলে legacy record — active ধরা হয়।
  assert.equal(isDoctorInstantEligible({ ...eligible, accountStatus: undefined }), true);

  assert.equal(isDoctorInstantEligible({ ...eligible, verificationStatus: "pending" }), false);
  assert.equal(isDoctorInstantEligible({ ...eligible, verificationStatus: "rejected" }), false);
  assert.equal(isDoctorInstantEligible({ ...eligible, verifiedBadge: false }), false);
  assert.equal(isDoctorInstantEligible({ ...eligible, accountStatus: "suspended" }), false);
});

test("doctor is accepting instant consultation only when enabled, eligible and under capacity", () => {
  const base = {
    verificationStatus: "approved",
    verifiedBadge: true,
    accountStatus: "active",
    instantConsultation: { enabled: true, capacity: 2 },
  };
  assert.equal(isDoctorAcceptingInstant(base, 0), true);
  assert.equal(isDoctorAcceptingInstant(base, 1), true);
  // Capacity পূর্ণ — আর নেওয়া যাবে না।
  assert.equal(isDoctorAcceptingInstant(base, 2), false);
  assert.equal(isDoctorAcceptingInstant(base, 5), false);

  // Disabled — capacity থাকলেও নয়।
  assert.equal(
    isDoctorAcceptingInstant({ ...base, instantConsultation: { enabled: false, capacity: 2 } }, 0),
    false,
  );
  // সেটিংস নেই — নয়।
  assert.equal(isDoctorAcceptingInstant({ ...base, instantConsultation: null }, 0), false);
  // Ineligible doctor enabled থাকলেও নয়।
  assert.equal(
    isDoctorAcceptingInstant({ ...base, verifiedBadge: false }, 0),
    false,
  );
  // Capacity না দিলে default।
  assert.equal(
    isDoctorAcceptingInstant({ ...base, instantConsultation: { enabled: true } }, 0),
    true,
  );
  assert.equal(
    isDoctorAcceptingInstant({ ...base, instantConsultation: { enabled: true } }, DEFAULT_INSTANT_CAPACITY),
    false,
  );
});

test("instant request status transitions are explicit and reject invalid moves", () => {
  assert.equal(canTransitionInstantRequest("pending", "accepted"), true);
  assert.equal(canTransitionInstantRequest("pending", "rejected"), true);
  assert.equal(canTransitionInstantRequest("pending", "cancelled"), true);
  assert.equal(canTransitionInstantRequest("pending", "expired"), true);
  assert.equal(canTransitionInstantRequest("accepted", "completed"), true);
  assert.equal(canTransitionInstantRequest("accepted", "cancelled"), true);

  // অবৈধ transition।
  assert.equal(canTransitionInstantRequest("pending", "completed"), false);
  assert.equal(canTransitionInstantRequest("accepted", "accepted"), false);
  assert.equal(canTransitionInstantRequest("accepted", "rejected"), false);
  assert.equal(canTransitionInstantRequest("rejected", "accepted"), false);
  assert.equal(canTransitionInstantRequest("cancelled", "accepted"), false);
  assert.equal(canTransitionInstantRequest("expired", "accepted"), false);
  assert.equal(canTransitionInstantRequest("completed", "accepted"), false);
  assert.equal(canTransitionInstantRequest(undefined, "accepted"), false);
  assert.equal(canTransitionInstantRequest("unknown", "accepted"), false);
});

test("instant request expiration is based on expiresAt and only applies to pending", () => {
  const now = new Date("2026-12-26T12:00:00.000Z");
  assert.equal(
    isInstantRequestExpired({ status: "pending", expiresAt: "2026-12-26T11:59:00.000Z" }, now),
    true,
  );
  assert.equal(
    isInstantRequestExpired({ status: "pending", expiresAt: "2026-12-26T12:01:00.000Z" }, now),
    false,
  );
  // Accepted request মেয়াদোত্তীর্ণ হয় না।
  assert.equal(
    isInstantRequestExpired({ status: "accepted", expiresAt: "2026-12-26T11:00:00.000Z" }, now),
    false,
  );
  // Invalid date — নিরাপদভাবে expired ধরা হয়।
  assert.equal(isInstantRequestExpired({ status: "pending", expiresAt: "not-a-date" }, now), true);
});

test("queue position is computed from real pending requests only", () => {
  const first = { _id: new ObjectId(), createdAt: new Date("2026-12-26T10:00:00.000Z") };
  const second = { _id: new ObjectId(), createdAt: new Date("2026-12-26T10:01:00.000Z") };
  const third = { _id: new ObjectId(), createdAt: new Date("2026-12-26T10:02:00.000Z") };
  const pending = [third, first, second];

  assert.equal(computeQueuePosition(pending, String(first._id)), 1);
  assert.equal(computeQueuePosition(pending, String(second._id)), 2);
  assert.equal(computeQueuePosition(pending, String(third._id)), 3);
  // তালিকায় নেই — null (অনুমান নয়)।
  assert.equal(computeQueuePosition(pending, String(new ObjectId())), null);
  assert.equal(computeQueuePosition([], String(first._id)), null);
});

test("instant consultation schemas enforce strict validation", () => {
  const doctorId = String(new ObjectId());
  assert.equal(
    instantRequestCreateSchema.safeParse({ doctorId, reason: "Fever for two days" }).success,
    true,
  );
  assert.equal(
    instantRequestCreateSchema.safeParse({ doctorId, reason: "hi" }).success,
    false,
  );
  assert.equal(
    instantRequestCreateSchema.safeParse({ doctorId: "bad", reason: "Fever for two days" }).success,
    false,
  );
  // Fee/status client দিতে পারবে না।
  assert.equal(
    instantRequestCreateSchema.safeParse({ doctorId, reason: "Fever for two days", fee: 1 }).success,
    false,
  );
  assert.equal(
    instantRequestCreateSchema.safeParse({ doctorId, reason: "Fever for two days", status: "accepted" }).success,
    false,
  );

  assert.equal(instantRequestDecisionSchema.safeParse({ action: "accept" }).success, true);
  assert.equal(instantRequestDecisionSchema.safeParse({ action: "reject", note: "Busy" }).success, true);
  assert.equal(instantRequestDecisionSchema.safeParse({ action: "cancel" }).success, false);
  assert.equal(instantRequestDecisionSchema.safeParse({ action: "accept", extra: 1 }).success, false);

  assert.equal(instantRequestCancelSchema.safeParse({}).success, true);
  assert.equal(instantRequestCancelSchema.safeParse({ reason: "Changed my mind" }).success, true);

  assert.equal(instantAvailabilitySchema.safeParse({ enabled: true }).success, true);
  assert.equal(instantAvailabilitySchema.safeParse({ enabled: true, capacity: 3 }).success, true);
  assert.equal(instantAvailabilitySchema.safeParse({ enabled: true, capacity: 0 }).success, false);
  assert.equal(instantAvailabilitySchema.safeParse({ enabled: true, capacity: 6 }).success, false);
  assert.equal(instantAvailabilitySchema.safeParse({ enabled: "yes" }).success, false);
});

test("instant request serialization hides patient identity unless explicitly included", () => {
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const doc = {
    _id: new ObjectId(),
    reference: generateInstantReference(),
    patientId,
    doctorId,
    doctorUserId: new ObjectId(),
    patientName: "Sensitive Patient",
    doctorName: "Dr. Farhana Rahman",
    clinic: "ProCare Heart Institute",
    fee: 1200,
    mode: "online",
    reason: "Chest discomfort",
    status: "pending",
    expiresAt: new Date("2026-12-26T12:05:00.000Z"),
    createdAt: new Date("2026-12-26T12:00:00.000Z"),
    updatedAt: new Date("2026-12-26T12:00:00.000Z"),
  };

  const publicView = serializeInstantRequest(doc);
  assert.equal("patientId" in publicView, false);
  assert.equal("patientName" in publicView, false);
  assert.equal(publicView.reference, doc.reference);
  assert.equal(publicView.doctorId, String(doctorId));

  const ownerView = serializeInstantRequest(doc, { includePatient: true });
  assert.equal(ownerView.patientId, String(patientId));
  assert.equal(ownerView.patientName, "Sensitive Patient");
});

test("instant consultation reference format is stable", () => {
  const ref = generateInstantReference();
  assert.match(ref, /^PRC-INS-[0-9A-F]{8}$/);
  assert.notEqual(ref, generateInstantReference());
});

test("all /api/instant-consultations routes require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const fakeId = "507f1f77bcf86cd799439011";

  for (const [path, method] of [
    [`/api/instant-consultations/availability/${fakeId}`, "GET"],
    ["/api/instant-consultations/me/settings", "GET"],
    ["/api/instant-consultations/me/settings", "PUT"],
    ["/api/instant-consultations", "POST"],
    ["/api/instant-consultations/me", "GET"],
    ["/api/instant-consultations/doctor/incoming", "GET"],
    [`/api/instant-consultations/${fakeId}/decision`, "PATCH"],
    [`/api/instant-consultations/${fakeId}/cancel`, "PATCH"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401, `${method} ${path} must require authentication.`);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});

test("accepted instant consultation builds a pending appointment with server-controlled fee", () => {
  const now = new Date("2026-12-26T12:00:00.000Z");
  const appointmentId = new ObjectId();
  const patientId = new ObjectId();
  const doctorId = new ObjectId();
  const doctorUserId = new ObjectId();
  const instantRequestId = new ObjectId();

  const doc = buildInstantAppointmentDocument({
    appointmentId,
    bookingReference: "PRC-ABCD1234",
    patientId,
    doctorId,
    doctorUserId,
    doctorName: "Dr. Farhana Rahman",
    clinic: "ProCare Heart Institute",
    fee: 1200,
    reason: "Chest discomfort",
    instantRequestId,
    now,
  });

  // Payment ছাড়া consultation শুরু হবে না — appointment pending অবস্থায় থাকে।
  assert.equal(doc.status, "pending");
  assert.equal(doc.mode, "online");
  // Fee server-controlled — doctor-এর প্রকৃত fee।
  assert.equal(doc.fee, 1200);
  // Hold window 10 মিনিট।
  assert.equal(
    (doc.holdExpiresAt as Date).getTime() - now.getTime(),
    INSTANT_APPOINTMENT_HOLD_MS,
  );
  // Instant request linkage।
  assert.equal(String(doc.instantRequestId), String(instantRequestId));
  assert.equal(String(doc.slotId), `instant:${instantRequestId.toHexString()}`);
  // Dhaka local date/time snapshot।
  assert.equal(doc.localDate, "2026-12-26");
  assert.equal(doc.start, "18:00");
  assert.equal(doc.end, "18:30");
  // Ownership fields।
  assert.equal(String(doc.patientId), String(patientId));
  assert.equal(String(doc.doctorId), String(doctorId));
  assert.equal(String(doc.doctorUserId), String(doctorUserId));
});

test("instant appointment hold window is 10 minutes and never zero", () => {
  assert.equal(INSTANT_APPOINTMENT_HOLD_MS, 10 * 60 * 1000);
  assert.ok(INSTANT_APPOINTMENT_HOLD_MS > 0);
});
