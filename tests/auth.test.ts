import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";
import { isActiveAccountStatus } from "../src/lib/auth.js";
import { isTokenVersionValid } from "../src/middleware/auth.middleware.js";

test("Protected API security tests", async (context) => {
  const server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error ? reject(error) : resolve(),
      );
    });
  });

  const address = server.address();

  assert.ok(address && typeof address !== "string");

  const baseURL = `http://127.0.0.1:${address.port}`;

  // Token ছাড়া protected API access বন্ধ থাকবে
  await context.test("Reject missing token", async () => {
    const response = await fetch(
      `${baseURL}/api/users/me`,
    );

    assert.equal(response.status, 401);
  });

  // Invalid JWT গ্রহণ করা যাবে না
  await context.test("Reject invalid JWT", async () => {
    const response = await fetch(
      `${baseURL}/api/users/me`,
      {
        headers: {
          Authorization: "Bearer invalid-token",
        },
      },
    );

    assert.equal(response.status, 401);
  });

  // Token ছাড়া admin API access করা যাবে না
  await context.test("Protect admin API", async () => {
    const response = await fetch(
      `${baseURL}/api/users/admin/check`,
    );

    assert.equal(response.status, 401);
  });

  // Token ছাড়া operator API access করা যাবে না
  await context.test("Protect operator API", async () => {
    const response = await fetch(
      `${baseURL}/api/users/operator/check`,
    );

    assert.equal(response.status, 401);
  });

  // ভুল endpoint-এর জন্য 404 response
  await context.test("Handle unknown route", async () => {
    const response = await fetch(
      `${baseURL}/api/unknown-route`,
    );

    assert.equal(response.status, 404);
  });
});

test("Account status check for session creation", () => {
  assert.equal(isActiveAccountStatus(null), false);
  assert.equal(isActiveAccountStatus(undefined), false);
  assert.equal(isActiveAccountStatus({ accountStatus: "suspended" }), false);
  assert.equal(isActiveAccountStatus({ accountStatus: "active" }), true);
  assert.equal(isActiveAccountStatus({}), true);
});

test("Token version validation handles legacy and revoked tokens", () => {
  assert.equal(isTokenVersionValid(undefined, undefined), true);
  assert.equal(isTokenVersionValid(0, undefined), true);
  assert.equal(isTokenVersionValid(undefined, 1), false);
  assert.equal(isTokenVersionValid(0, 1), false);
  assert.equal(isTokenVersionValid(1, 1), true);
  assert.equal(isTokenVersionValid("1", 1), false);
  assert.equal(isTokenVersionValid(null, 0), false);
});