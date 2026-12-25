/**
 * Phase 16B.1 — Structured prescription lifecycle, authorization ও privacy tests।
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import {
  canAmendConsultation,
  canFinalizeConsultation,
  canReadConsultation,
  canWriteConsultation,
  consultationAmendmentSchema,
  consultationInputSchema,
  followUpDateSchema,
  isFollowUpDateValid,
  prescriptionItemSchema,
  resolvePrescriptionStatus,
} from "../src/lib/consultations.js";

const validInput = {
  symptoms: ["Fever", "Cough"],
  notes: "Patient presents with viral symptoms.",
  diagnosis: "Acute viral upper respiratory infection",
  clinicalAdvice: "Rest, hydration and monitor temperature.",
  followUpDate: "2026-12-30",
  prescriptions: [
    {
      name: "Paracetamol",
      strength: "500 mg",
      dosage: "1 tablet",
      frequency: "Every 8 hours",
      duration: "5 days",
      route: "Oral",
      instructions: "Take after meals if fever persists.",
    },
  ],
};

test("structured prescription input validates all clinical fields", () => {
  assert.equal(consultationInputSchema.safeParse(validInput).success, true);
  assert.equal(prescriptionItemSchema.safeParse({ name: "Paracetamol" }).success, true);
  assert.equal(prescriptionItemSchema.safeParse({ name: " " }).success, false);
  assert.equal(
    prescriptionItemSchema.safeParse({ name: "Paracetamol", forged: "x" }).success,
    false,
  );
  assert.equal(
    consultationInputSchema.safeParse({ ...validInput, patientId: "forged" }).success,
    false,
  );
  assert.equal(
    consultationInputSchema.safeParse({ ...validInput, followUpDate: "30-12-2026" }).success,
    false,
  );
  assert.equal(
    consultationInputSchema.safeParse({ ...validInput, diagnosis: "x".repeat(2001) }).success,
    false,
  );
});

test("follow-up date must be a valid date and not before the consultation date", () => {
  assert.equal(followUpDateSchema.safeParse("2026-12-30").success, true);
  assert.equal(followUpDateSchema.safeParse("2026-13-45").success, false);
  assert.equal(isFollowUpDateValid(undefined, "2026-12-25"), true);
  assert.equal(isFollowUpDateValid("2026-12-30", "2026-12-25"), true);
  assert.equal(isFollowUpDateValid("2026-12-25", "2026-12-25"), true);
  assert.equal(isFollowUpDateValid("2026-12-24", "2026-12-25"), false);
  assert.equal(isFollowUpDateValid("not-a-date", "2026-12-25"), false);
});

test("amendment requires a reason and rejects extra fields", () => {
  const valid = { reason: "Corrected dosage", ...validInput };
  assert.equal(consultationAmendmentSchema.safeParse(valid).success, true);
  assert.equal(consultationAmendmentSchema.safeParse({ ...valid, reason: " " }).success, false);
  assert.equal(consultationAmendmentSchema.safeParse({ ...valid, role: "admin" }).success, false);
});

test("prescription status resolves for legacy records and explicit values", () => {
  assert.equal(resolvePrescriptionStatus({ prescriptionStatus: "finalized" }, { status: "in_progress" }), "finalized");
  assert.equal(resolvePrescriptionStatus({ prescriptionStatus: "draft" }, { status: "completed" }), "draft");
  assert.equal(resolvePrescriptionStatus({}, { status: "completed" }), "finalized");
  assert.equal(resolvePrescriptionStatus({}, { status: "in_progress" }), "draft");
  assert.equal(resolvePrescriptionStatus(null, { status: "completed" }), "finalized");
});

test("only the assigned treating doctor can finalize or amend a prescription", () => {
  const doctorUserId = new ObjectId();
  const otherDoctorId = new ObjectId();
  const appointment = { doctorUserId, status: "in_progress" };
  const draft = { prescriptionStatus: "draft" };
  const finalized = { prescriptionStatus: "finalized" };

  assert.equal(canFinalizeConsultation({ id: String(doctorUserId), role: "doctor" }, appointment, draft), true);
  assert.equal(canFinalizeConsultation({ id: String(otherDoctorId), role: "doctor" }, appointment, draft), false);
  assert.equal(canFinalizeConsultation({ id: String(doctorUserId), role: "operator" }, appointment, draft), false);
  assert.equal(canFinalizeConsultation({ id: String(doctorUserId), role: "doctor" }, appointment, finalized), false);
  assert.equal(
    canFinalizeConsultation({ id: String(doctorUserId), role: "doctor" }, { ...appointment, status: "completed" }, draft),
    false,
  );
  assert.equal(canFinalizeConsultation({ id: String(doctorUserId), role: "doctor" }, appointment, null), false);

  assert.equal(canAmendConsultation({ id: String(doctorUserId), role: "doctor" }, appointment, finalized), true);
  assert.equal(
    canAmendConsultation({ id: String(doctorUserId), role: "doctor" }, { ...appointment, status: "completed" }, finalized),
    true,
  );
  assert.equal(canAmendConsultation({ id: String(doctorUserId), role: "doctor" }, appointment, draft), false);
  assert.equal(canAmendConsultation({ id: String(otherDoctorId), role: "doctor" }, appointment, finalized), false);
  assert.equal(canAmendConsultation({ id: String(doctorUserId), role: "user" }, appointment, finalized), false);
});

test("patient ownership and cross-patient access remain enforced", () => {
  const patientId = new ObjectId();
  const otherPatientId = new ObjectId();
  const doctorUserId = new ObjectId();
  const appointment = { patientId, doctorUserId, status: "in_progress" };

  assert.equal(canReadConsultation({ id: String(patientId), role: "user" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(otherPatientId), role: "user" }, appointment), false);
  assert.equal(canReadConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
  assert.equal(canReadConsultation({ id: String(new ObjectId()), role: "doctor" }, appointment), false);
  assert.equal(canWriteConsultation({ id: String(patientId), role: "user" }, appointment), false);
  assert.equal(canWriteConsultation({ id: String(doctorUserId), role: "doctor" }, appointment), true);
});
