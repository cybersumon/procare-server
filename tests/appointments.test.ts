import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  appointmentListQuerySchema,
  cancelAppointmentSchema,
  canDoctorTransitionStatus,
  createAppointmentSchema,
  doctorAppointmentStatusSchema,
  generateBookingReference,
  rescheduleAppointmentSchema,
  serializeAdminAppointment,
} from "../src/lib/appointments.js";

test("appointment schemas block client-supplied price and invalid inputs", () => {
  const valid = {
    doctorId: "507f1f77bcf86cd799439011",
    slotId: "slot-123",
    reason: "Chest discomfort for two days",
  };

  assert.equal(createAppointmentSchema.safeParse(valid).success, true);
  assert.equal(createAppointmentSchema.safeParse({ ...valid, fee: 1 }).success, false);
  assert.equal(createAppointmentSchema.safeParse({ ...valid, price: 1 }).success, false);
  assert.equal(createAppointmentSchema.safeParse({ ...valid, status: "confirmed" }).success, false);
  assert.equal(createAppointmentSchema.safeParse({ ...valid, doctorId: "bad-id" }).success, false);
  assert.equal(createAppointmentSchema.safeParse({ ...valid, reason: "hi" }).success, false);

  assert.equal(cancelAppointmentSchema.safeParse({}).success, true);
  assert.equal(cancelAppointmentSchema.safeParse({ reason: "Schedule changed" }).success, true);
  assert.equal(doctorAppointmentStatusSchema.safeParse({ status: "in_progress", attendance: "present" }).success, true);
  assert.equal(doctorAppointmentStatusSchema.safeParse({ status: "confirmed" }).success, false);
  assert.equal(appointmentListQuerySchema.safeParse({ status: "pending", page: "1", limit: "10" }).success, true);
  assert.equal(rescheduleAppointmentSchema.safeParse({ slotId: "slot-next" }).success, true);
  assert.equal(rescheduleAppointmentSchema.safeParse({ slotId: "" }).success, false);
  assert.equal(rescheduleAppointmentSchema.safeParse({ slotId: "slot-next", fee: 5 }).success, false);
});

test("appointment status transitions and booking reference generation", () => {
  assert.equal(canDoctorTransitionStatus("confirmed", "in_progress"), true);
  assert.equal(canDoctorTransitionStatus("in_progress", "completed"), true);
  assert.equal(canDoctorTransitionStatus("pending", "in_progress"), false);
  assert.equal(canDoctorTransitionStatus("pending", "completed"), false);
  assert.equal(canDoctorTransitionStatus("cancelled", "in_progress"), false);
  assert.equal(canDoctorTransitionStatus("completed", "in_progress"), false);

  const ref = generateBookingReference();
  assert.match(ref, /^PRC-[0-9A-F]{8}$/);
});

test("admin appointment serialization keeps booking fields and excludes clinical data", () => {
  const patientId = "507f1f77bcf86cd799439011";
  const appointment = {
    _id: "507f1f77bcf86cd799439012",
    patientId,
    doctorId: "507f1f77bcf86cd799439013",
    doctorUserId: "507f1f77bcf86cd799439014",
    bookingReference: "PRC-12345678",
    slotId: "slot-1",
    startAt: new Date("2026-10-01T10:00:00Z"),
    fee: 1200,
    mode: "in_person",
    status: "confirmed",
    reason: "Private clinical reason",
    symptoms: ["Private symptom"],
    prescriptions: [{ name: "Private medicine" }],
    notes: "Private note",
    medicalProfile: { allergies: ["Private allergy"] },
  };

  const serialized = serializeAdminAppointment(appointment);
  assert.equal(serialized.bookingReference, appointment.bookingReference);
  assert.equal(serialized.fee, appointment.fee);
  assert.equal(serialized.status, appointment.status);
  assert.equal(serialized.patientId, patientId);
  assert.equal("reason" in serialized, false);
  assert.equal("symptoms" in serialized, false);
  assert.equal("prescriptions" in serialized, false);
  assert.equal("notes" in serialized, false);
  assert.equal("medicalProfile" in serialized, false);
});

test("all /api/appointments routes require JWT authentication", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/appointments/me", "GET"],
    ["/api/appointments/doctor/queue", "GET"],
    ["/api/appointments/507f1f77bcf86cd799439011", "GET"],
    ["/api/appointments", "POST"],
    ["/api/appointments/507f1f77bcf86cd799439011/cancel", "PATCH"],
    ["/api/appointments/507f1f77bcf86cd799439011/reschedule", "PATCH"],
    ["/api/appointments/507f1f77bcf86cd799439011/status", "PATCH"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});
