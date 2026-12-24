import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { ObjectId } from "mongodb";

import app from "../src/index.js";
import {
  AvatarProviderUnavailableError,
  InvalidAvatarError,
  MAX_AVATAR_BYTES,
  parseAvatarMimeType,
  uploadAvatarToImgBB,
  validateAvatarImage,
} from "../src/lib/avatar.js";
import { serializeUserProfile, userProfilePatchSchema } from "../src/lib/user-profile.js";
import { syncDoctorAvatar } from "../src/routes/user.routes.js";

const pngImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("profile updates allow only editable optional fields", () => {
  assert.equal(userProfilePatchSchema.safeParse({ name: "Samira Example", bio: "Patient" }).success, true);
  assert.equal(userProfilePatchSchema.safeParse({ phone: null }).success, true);
  assert.equal(userProfilePatchSchema.safeParse({}).success, false);
  assert.equal(userProfilePatchSchema.safeParse({ role: "admin" }).success, false);
  assert.equal(userProfilePatchSchema.safeParse({ email: "other@example.com" }).success, false);
  assert.equal(userProfilePatchSchema.safeParse({ phone: "not a phone" }).success, false);
});

test("profile serialization omits roles, credentials, and clinical fields", () => {
  const record = Object.assign(
    { _id: new ObjectId(), name: "Samira Example", email: "samira@example.com" },
    { role: "admin", password: "secret", medicalProfile: { allergies: ["Pollen"] } },
  );
  const profile = serializeUserProfile(record);

  assert.deepEqual(profile, {
    id: String(record._id),
    name: "Samira Example",
    email: "samira@example.com",
    bio: null,
    phone: null,
    avatarUrl: null,
  });
  assert.equal("role" in profile, false);
  assert.equal("password" in profile, false);
});

test("avatar validation requires an allowed image MIME and matching file signature", () => {
  assert.equal(parseAvatarMimeType("image/png"), "image/png");
  assert.equal(parseAvatarMimeType("image/svg+xml"), null);
  assert.throws(() => validateAvatarImage(pngImage, "image/jpeg"), InvalidAvatarError);
  assert.throws(() => validateAvatarImage(Buffer.from("%PDF-1.7"), "application/pdf"), InvalidAvatarError);
  assert.throws(
    () => validateAvatarImage(Buffer.alloc(MAX_AVATAR_BYTES + 1), "image/png"),
    InvalidAvatarError,
  );
});

test("ImgBB upload is mocked, accepts only the expected HTTPS display URL, and hides credentials", async () => {
  let requestUrl = "";
  let requestMethod = "";
  const fetcher: typeof fetch = async (input, init) => {
    requestUrl = String(input);
    requestMethod = init?.method ?? "";
    return new Response(
      JSON.stringify({ success: true, data: { display_url: "https://i.ibb.co/example/avatar.png" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const avatarUrl = await uploadAvatarToImgBB(pngImage, "image/png", "test-server-key", fetcher);

  assert.equal(avatarUrl, "https://i.ibb.co/example/avatar.png");
  assert.equal(new URL(requestUrl).origin, "https://api.imgbb.com");
  assert.equal(requestMethod, "POST");
  assert.equal(avatarUrl.includes("test-server-key"), false);
});

test("ImgBB provider errors and untrusted returned hosts are controlled", async () => {
  const unavailableFetcher: typeof fetch = async () => new Response(null, { status: 503 });
  await assert.rejects(
    uploadAvatarToImgBB(pngImage, "image/png", "test-server-key", unavailableFetcher),
    AvatarProviderUnavailableError,
  );

  const untrustedUrlFetcher: typeof fetch = async () =>
    new Response(
      JSON.stringify({ success: true, data: { display_url: "https://attacker.example/avatar.png" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  await assert.rejects(
    uploadAvatarToImgBB(pngImage, "image/png", "test-server-key", untrustedUrlFetcher),
    AvatarProviderUnavailableError,
  );
});

test("ImgBB requests use a 10-second timeout and keep aborts on the controlled unavailable path", async () => {
  const originalTimeout = AbortSignal.timeout;
  const controller = new AbortController();
  controller.abort();
  let timeoutMilliseconds = 0;
  let receivedSignal: AbortSignal | undefined;

  AbortSignal.timeout = (milliseconds: number) => {
    timeoutMilliseconds = milliseconds;
    return controller.signal;
  };

  try {
    const abortedFetcher: typeof fetch = async (_input, init) => {
      receivedSignal = init?.signal ?? undefined;
      if (receivedSignal?.aborted) throw new DOMException("Request timed out.", "AbortError");
      return new Response(null, { status: 200 });
    };

    await assert.rejects(
      uploadAvatarToImgBB(pngImage, "image/png", "test-server-key", abortedFetcher),
      AvatarProviderUnavailableError,
    );
  } finally {
    AbortSignal.timeout = originalTimeout;
  }

  assert.equal(timeoutMilliseconds, 10_000);
  assert.equal(receivedSignal, controller.signal);
});

test("doctor avatar upload synchronizes doctor_profiles.avatarUrl by userId", async () => {
  const updates: Array<{ collection: string; filter: unknown; update: unknown }> = [];
  const db = {
    collection: (name: string) => ({
      updateOne: async (filter: unknown, update: unknown) => {
        updates.push({ collection: name, filter, update });
        return { matchedCount: 1, modifiedCount: 1 };
      },
    }),
  } as unknown as Parameters<typeof syncDoctorAvatar>[0];

  const doctorUserId = new ObjectId();
  const avatarUrl = "https://i.ibb.co/example/doctor.png";
  await syncDoctorAvatar(db, doctorUserId, "doctor", avatarUrl);

  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.collection, "doctor_profiles");
  assert.deepEqual(updates[0]?.filter, { userId: doctorUserId });
  const set = (updates[0]?.update as { $set: Record<string, unknown> }).$set;
  assert.equal(set.avatarUrl, avatarUrl);
  assert.ok(set.updatedAt instanceof Date);

  // Non-doctor account-এ doctor_profiles update হয় না।
  await syncDoctorAvatar(db, new ObjectId(), "user", avatarUrl);
  assert.equal(updates.length, 1);
});

test("profile, avatar, contact retry, and admin ticket routes are private where required", async (context) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  context.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const unauthenticatedRequests: Array<{ path: string; init?: RequestInit }> = [
    { path: "/api/users/me/profile" },
    {
      path: "/api/users/me/profile",
      init: {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Samira" }),
      },
    },
    {
      path: "/api/users/me/avatar",
      init: { method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(pngImage) },
    },
    { path: "/api/admin/tickets" },
  ];

  for (const { path, init } of unauthenticatedRequests) {
    const response = await fetch(`${baseUrl}${path}`, init);
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get("cache-control"), "private, no-store", path);
  }

  const invalidPublicTicket = await fetch(`${baseUrl}/api/contact/tickets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "A", email: "invalid", subject: "", message: "" }),
  });
  assert.equal(invalidPublicTicket.status, 400);
});
