import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import {
  normalizePatientMedicalProfile,
  patientMedicalProfilePatchSchema,
} from "../src/lib/patient-medical-profile.js";

test("patient medical profile validates optional, bounded fields and rejects unknown data", () => {
  assert.equal(
    patientMedicalProfilePatchSchema.safeParse({
      bloodGroup: "O+",
      allergies: ["Pollen"],
      conditions: ["Asthma"],
      medicines: ["Example medicine"],
    }).success,
    true,
  );
  assert.equal(patientMedicalProfilePatchSchema.safeParse({}).success, false);
  assert.equal(patientMedicalProfilePatchSchema.safeParse({ role: "admin" }).success, false);
  assert.equal(patientMedicalProfilePatchSchema.safeParse({ bloodGroup: "Unknown" }).success, false);
  assert.equal(patientMedicalProfilePatchSchema.safeParse({ allergies: [" "] }).success, false);
  assert.equal(patientMedicalProfilePatchSchema.safeParse({ medicines: null }).success, true);
});

test("missing patient-provided medical details are represented as not reported", () => {
  assert.deepEqual(normalizePatientMedicalProfile(undefined), {
    bloodGroup: null,
    allergies: [],
    conditions: [],
    medicines: [],
  });
  assert.throws(
    () => normalizePatientMedicalProfile({ bloodGroup: "invalid" }),
    /Stored patient medical profile is invalid/,
  );
});

test("patient medical profile endpoints require auth and prevent caching", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const getResponse = await fetch(`${baseUrl}/api/users/me/medical-profile`);
  assert.equal(getResponse.status, 401);
  assert.equal(getResponse.headers.get("cache-control"), "private, no-store");

  const patchResponse = await fetch(`${baseUrl}/api/users/me/medical-profile`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bloodGroup: "O+" }),
  });
  assert.equal(patchResponse.status, 401);
  assert.equal(patchResponse.headers.get("cache-control"), "private, no-store");
});
