import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import { buildSessionRevocationFilter, buildStatusUpdateDocument, canChangeStatus, listQuerySchema, statusSchema } from "../src/routes/admin.routes.js";

test("admin input and suspension policy", () => {
  assert.equal(listQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(listQuerySchema.safeParse({ role: "unknown" }).success, false);
  assert.equal(listQuerySchema.safeParse({ limit: "51" }).success, false);
  assert.equal(listQuerySchema.safeParse({ status: "suspended", page: "1", limit: "20" }).success, true);
  assert.equal(statusSchema.safeParse({ status: "paused" }).success, false);
  assert.equal(statusSchema.safeParse({ status: "active", role: "admin" }).success, false);
  assert.equal(canChangeStatus("a", "a", "user", "suspended"), false);
  assert.equal(canChangeStatus("a", "b", "admin", "suspended"), false);
  assert.equal(canChangeStatus("a", "b", "user", "suspended"), true);
  assert.equal(canChangeStatus("a", "a", "admin", "active"), true);
});

test("session revocation filter matches both string and ObjectId userId", () => {
  const hexId = "507f1f77bcf86cd799439011";
  const filter = buildSessionRevocationFilter(hexId);
  const values = filter.userId.$in;
  assert.equal(values.length, 2);
  assert.equal(values[0], hexId);
  assert.ok(values[1] instanceof ObjectId);
  assert.equal(values[1].toHexString(), hexId);

  const nonObjectIdFilter = buildSessionRevocationFilter("plain-id");
  assert.deepEqual(nonObjectIdFilter.userId.$in, ["plain-id"]);
});

test("status update document increments tokenVersion only on suspension", () => {
  const now = new Date("2026-12-21T06:00:00.000Z");
  const suspendDoc = buildStatusUpdateDocument("suspended", now);
  assert.deepEqual(suspendDoc, {
    $set: { accountStatus: "suspended", updatedAt: now },
    $inc: { tokenVersion: 1 },
  });

  const activeDoc = buildStatusUpdateDocument("active", now);
  assert.deepEqual(activeDoc, {
    $set: { accountStatus: "active", updatedAt: now },
  });
});

test("admin routes require authentication", async () => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    for (const [path, method] of [["/api/admin/users", "GET"], ["/api/admin/users/invalid", "GET"], ["/api/admin/users/invalid/status", "PATCH"]]) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method });
      assert.equal(response.status, 401);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
