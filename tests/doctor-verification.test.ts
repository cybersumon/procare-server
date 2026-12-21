import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  buildPublicDoctorMatch,
  canSubmitApplication,
  canToggleBadge,
  canTransitionVerificationStatus,
  doctorApplicationSchema,
  doctorBadgeSchema,
  doctorProfileUpdateSchema,
  doctorReviewSchema,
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
  assert.ok(match.specialty);
  assert.ok(match.city);
  assert.ok(match.$or);
  assert.equal(publicDoctorQuerySchema.safeParse({ minFee: "2000", maxFee: "500" }).success, false);
  assert.equal("credentialDocument" in publicDoctorProjection, false);
  assert.equal("rejectionReason" in publicDoctorProjection, false);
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
