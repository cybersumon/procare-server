import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  createDepartmentSchema,
  departmentListQuerySchema,
  updateDepartmentSchema,
} from "../src/lib/departments.js";
import { serializeAdminTransaction } from "../src/lib/payments.js";
import { adminTransactionQuerySchema } from "../src/routes/admin.routes.js";

test("department and transaction audit inputs are strictly validated and paginated", () => {
  assert.deepEqual(
    createDepartmentSchema.parse({ specialty: "Cardiology", conditionKeywords: ["Chest pain"] }),
    {
      specialty: "Cardiology",
      conditionKeywords: ["Chest pain"],
      active: true,
    },
  );
  assert.equal(
    createDepartmentSchema.safeParse({
      specialty: "Cardiology",
      conditionKeywords: ["Chest pain", "chest pain"],
    }).success,
    false,
  );
  assert.equal(createDepartmentSchema.safeParse({ specialty: "Cardiology", doctorId: "untrusted" }).success, false);
  assert.equal(updateDepartmentSchema.safeParse({ active: false }).success, true);
  assert.equal(updateDepartmentSchema.safeParse({}).success, false);
  assert.deepEqual(departmentListQuerySchema.parse({ active: "false" }), {
    page: 1,
    limit: 20,
    active: false,
  });
  assert.equal(departmentListQuerySchema.safeParse({ page: "0" }).success, false);

  assert.equal(adminTransactionQuerySchema.safeParse({ page: "2", limit: "10", status: "paid" }).success, true);
  assert.equal(adminTransactionQuerySchema.safeParse({ status: "settled" }).success, false);
  assert.equal(adminTransactionQuerySchema.safeParse({ limit: "51" }).success, false);
});

test("admin transaction audit uses a safe field allowlist", () => {
  const serialized = serializeAdminTransaction({
    _id: new ObjectId(),
    appointmentId: new ObjectId(),
    patientId: new ObjectId(),
    doctorId: new ObjectId(),
    bookingReference: "PRC-12345678",
    tranId: "PRC-TXN-DEMO",
    amount: 600,
    currency: "BDT",
    paymentStatus: "paid",
    gatewayStatus: "VALID",
    reconciliationRequired: false,
    reconciliationNote: null,
    validatedAt: new Date("2026-12-21T12:00:00.000Z"),
    createdAt: new Date("2026-12-21T11:00:00.000Z"),
    updatedAt: new Date("2026-12-21T12:00:00.000Z"),
    valId: "private-validation-id",
    gatewayUrl: "https://gateway.invalid/secret-session",
    storePasswd: "never-expose",
    reason: "private clinical reason",
    symptoms: ["private symptom"],
    prescriptions: [{ name: "private medicine" }],
  });

  assert.equal(serialized.amount, 600);
  assert.equal(serialized.paymentStatus, "paid");
  assert.equal("valId" in serialized, false);
  assert.equal("gatewayUrl" in serialized, false);
  assert.equal("storePasswd" in serialized, false);
  assert.equal("reason" in serialized, false);
  assert.equal("symptoms" in serialized, false);
  assert.equal("prescriptions" in serialized, false);
});

test("operator analytics and admin dashboard endpoints require authorization", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  for (const [path, method] of [
    ["/api/analytics/operator", "GET"],
    ["/api/admin/analytics", "GET"],
    ["/api/admin/appointments", "GET"],
    ["/api/admin/transactions", "GET"],
    ["/api/admin/departments", "GET"],
    ["/api/admin/departments", "POST"],
    [`/api/admin/departments/${new ObjectId()}`, "PATCH"],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401);
  }
});
