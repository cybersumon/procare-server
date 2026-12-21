import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import { canChangeStatus, listQuerySchema, statusSchema } from "../src/routes/admin.routes.js";

test("admin input and suspension policy", () => {
  assert.equal(listQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(listQuerySchema.safeParse({ role: "unknown" }).success, false);
  assert.equal(statusSchema.safeParse({ status: "paused" }).success, false);
  assert.equal(statusSchema.safeParse({ status: "active", role: "admin" }).success, false);
  assert.equal(canChangeStatus("a", "a", "user", "suspended"), false);
  assert.equal(canChangeStatus("a", "b", "admin", "suspended"), false);
  assert.equal(canChangeStatus("a", "b", "user", "suspended"), true);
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
