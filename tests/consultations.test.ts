import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  canReadConsultation,
  canWriteConsultation,
  consultationInputSchema,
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

test("consultation access is limited to the owning patient and assigned doctor", () => {
  const patientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = { patientId, doctorUserId };

  assert.equal(canReadConsultation({ id: String(patientId), role: "user" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(patientId), role: "operator" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(patientId), role: "admin" }, appointment), false);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "operator" }, appointment), false);
  assert.equal(canReadConsultation({ id: String(new ObjectId()), role: "doctor" }, appointment), false);

  assert.equal(canWriteConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
  assert.equal(canWriteConsultation({ id: String(patientId), role: "user" }, appointment), false);
  assert.equal(canWriteConsultation({ id: String(doctorUserId), role: "operator" }, appointment), false);
});

test("consultation records are unavailable before a visit starts", () => {
  assert.equal(isConsultationStatusAvailable("pending"), false);
  assert.equal(isConsultationStatusAvailable("confirmed"), false);
  assert.equal(isConsultationStatusAvailable("in_progress"), true);
  assert.equal(isConsultationStatusAvailable("completed"), true);
  assert.equal(isConsultationStatusAvailable("cancelled"), false);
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
});
