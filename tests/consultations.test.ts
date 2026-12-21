import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  canReadConsultation,
  canJoinOnlineConsultationMeeting,
  canReadSharedConsultation,
  canReadSharedMedicalProfile,
  canManageConsultationSharing,
  canStartOnlineConsultationMeeting,
  canWriteConsultation,
  canAccessAssignedConsultation,
  consultationInputSchema,
  consultationSharingSchema,
  isConsultationStatusAvailable,
} from "../src/lib/consultations.js";

test("consultation input is strict and validates private clinical fields", () => {
  const valid = {
    symptoms: ["Headache"],
    notes: "Patient reports symptoms for two days.",
    prescriptions: [{ name: "Example medicine", instructions: "As directed by the assigned doctor." }],
  };

  assert.equal(consultationInputSchema.safeParse(valid).success, true);
  assert.equal(consultationInputSchema.safeParse({ ...valid, patientId: "forged" }).success, false);
  assert.equal(consultationInputSchema.safeParse({ ...valid, notes: " " }).success, false);
  assert.equal(
    consultationInputSchema.safeParse({
      ...valid,
      prescriptions: [{ name: " ", instructions: "Use as directed" }],
    }).success,
    false,
  );
});

test("consultation access is limited to the owning patient and assigned doctor during an active visit", () => {
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = { patientId, doctorUserId, status: "in_progress" };

  assert.equal(canReadConsultation({ id: String(patientId), role: "user" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "operator" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(patientId), role: "admin" }, appointment), false);
  assert.equal(canReadConsultation({ id: String(new ObjectId()), role: "doctor" }, appointment), false);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "doctor" }, { ...appointment, status: "completed" }), false);

  assert.equal(canWriteConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
  assert.equal(canWriteConsultation({ id: String(doctorUserId), role: "operator" }, appointment), true);
  assert.equal(canWriteConsultation({ id: String(patientId), role: "user" }, appointment), false);
  assert.equal(
    canAccessAssignedConsultation({ id: String(new ObjectId()), role: "operator" }, appointment),
    false,
  );
});

test("consultation sharing defaults to deny and is bound to the owning patient and active appointment", () => {
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointmentId = new ObjectId();
  const consultationId = new ObjectId();
  const appointment = {
    _id: appointmentId,
    patientId,
    doctorUserId,
    status: "confirmed",
  };
  const doctor = { id: String(doctorUserId), role: "doctor" as const };
  const share = {
    patientId,
    appointmentId,
    sharedConsultationIds: [consultationId],
    shareMedicalProfile: true,
  };

  assert.equal(canManageConsultationSharing({ id: String(patientId), role: "user" }, appointment), true);
  assert.equal(canManageConsultationSharing({ id: String(doctorUserId), role: "doctor" }, appointment), false);
  assert.equal(canManageConsultationSharing({ id: String(new ObjectId()), role: "user" }, appointment), false);
  assert.equal(canReadSharedConsultation(doctor, appointment, consultationId), false);
  assert.equal(canReadSharedConsultation(doctor, appointment, consultationId, share), true);
  assert.equal(canReadSharedConsultation(doctor, appointment, new ObjectId(), share), false);
  assert.equal(
    canReadSharedConsultation(doctor, { ...appointment, status: "completed" }, consultationId, share),
    false,
  );
  assert.equal(
    canReadSharedConsultation(doctor, appointment, consultationId, {
      ...share,
      patientId: new ObjectId(),
    }),
    false,
  );
  assert.equal(
    canReadSharedConsultation(doctor, { ...appointment, _id: new ObjectId() }, consultationId, share),
    false,
  );
  assert.equal(canReadSharedMedicalProfile(doctor, appointment), false);
  assert.equal(canReadSharedMedicalProfile(doctor, appointment, share), true);
  assert.equal(
    canReadSharedMedicalProfile(doctor, appointment, { ...share, shareMedicalProfile: false }),
    false,
  );
});

test("consultation sharing input rejects duplicate IDs and extra properties", () => {
  const id = String(new ObjectId());
  assert.equal(
    consultationSharingSchema.safeParse({
      consultationIds: [id],
      shareMedicalProfile: false,
    }).success,
    true,
  );
  assert.equal(
    consultationSharingSchema.safeParse({
      consultationIds: [id, id],
      shareMedicalProfile: false,
    }).success,
    false,
  );
  assert.equal(
    consultationSharingSchema.safeParse({
      consultationIds: [],
      shareMedicalProfile: false,
      patientId: String(new ObjectId()),
    }).success,
    false,
  );
});

test("consultation records are unavailable before a visit starts", () => {
  assert.equal(isConsultationStatusAvailable("pending"), false);
  assert.equal(isConsultationStatusAvailable("confirmed"), false);
  assert.equal(isConsultationStatusAvailable("in_progress"), true);
  assert.equal(isConsultationStatusAvailable("completed"), true);
  assert.equal(isConsultationStatusAvailable("cancelled"), false);
});

test("online meetings require the assigned practitioner or owning patient and an active online visit", () => {
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = {
    patientId,
    doctorUserId,
    mode: "online",
    status: "confirmed",
  };

  assert.equal(
    canStartOnlineConsultationMeeting({ id: String(doctorUserId), role: "doctor" }, appointment),
    true,
  );
  assert.equal(
    canStartOnlineConsultationMeeting({ id: String(doctorUserId), role: "operator" }, appointment),
    true,
  );
  assert.equal(
    canStartOnlineConsultationMeeting({ id: String(new ObjectId()), role: "doctor" }, appointment),
    false,
  );
  assert.equal(
    canJoinOnlineConsultationMeeting({ id: String(patientId), role: "user" }, appointment),
    true,
  );
  assert.equal(
    canJoinOnlineConsultationMeeting({ id: String(new ObjectId()), role: "user" }, appointment),
    false,
  );
  assert.equal(
    canStartOnlineConsultationMeeting(
      { id: String(doctorUserId), role: "doctor" },
      { ...appointment, mode: "in_person" },
    ),
    false,
  );
  assert.equal(
    canJoinOnlineConsultationMeeting(
      { id: String(patientId), role: "user" },
      { ...appointment, status: "completed" },
    ),
    false,
  );
});

test("consultation endpoints require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const getResponse = await fetch(
    `${baseUrl}/api/consultations/appointments/507f1f77bcf86cd799439011`,
  );
  assert.equal(getResponse.status, 401);
  assert.equal(getResponse.headers.get("cache-control"), "private, no-store");

  for (const path of [
    "/api/consultations/history",
    "/api/consultations/patients/507f1f77bcf86cd799439011/history",
    "/api/consultations/appointments/507f1f77bcf86cd799439011/notes",
    "/api/consultations/appointments/507f1f77bcf86cd799439011/sharing",
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }

  for (const path of [
    "/api/consultations/appointments/507f1f77bcf86cd799439011/meeting/start",
    "/api/consultations/appointments/507f1f77bcf86cd799439011/meeting/join",
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method: "POST" });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }

  const putResponse = await fetch(
    `${baseUrl}/api/consultations/appointments/507f1f77bcf86cd799439011`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symptoms: [],
        notes: "Visit note",
        prescriptions: [],
      }),
    },
  );
  assert.equal(putResponse.status, 401);

  const sharingResponse = await fetch(
    `${baseUrl}/api/consultations/appointments/507f1f77bcf86cd799439011/sharing`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consultationIds: [], shareMedicalProfile: false }),
    },
  );
  assert.equal(sharingResponse.status, 401);
});
