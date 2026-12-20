import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import app from "../src/index.js";

test("GET /api/health returns the expected response", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  // পরীক্ষা শেষ হলে অনুরোধ ব্যর্থ হলেও অস্থায়ী সার্ভার বন্ধ করি।
  context.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const response = await globalThis.fetch(`http://127.0.0.1:${address.port}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    success: true,
    service: "ProCare API",
    status: "ok",
  });
});
