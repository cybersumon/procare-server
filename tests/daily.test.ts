import assert from "node:assert/strict";
import { test } from "node:test";

import { createDailyProvider, DailyProviderError } from "../src/lib/daily.js";

test("Daily room and token requests enforce private two-person calls without real network access", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = { url: String(input), init: init ?? {} };
    requests.push(request);
    if (request.init.method === "POST" && request.url.endsWith("/rooms")) {
      return new Response(
        JSON.stringify({
          name: "prc-31ad2d47-a659-44f7-9e6d-93b1a6209ea5",
          url: "https://demo.daily.co/prc-31ad2d47-a659-44f7-9e6d-93b1a6209ea5",
          privacy: "private",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (request.url.endsWith("/meeting-tokens")) {
      return new Response(JSON.stringify({ token: "mocked-token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  };
  const provider = createDailyProvider("server-only-key", fetcher);
  const roomName = "prc-31ad2d47-a659-44f7-9e6d-93b1a6209ea5";

  const room = await provider.createPrivateRoom(roomName, 1_900_000_000);
  assert.equal(room.name, roomName);
  assert.match(room.url, /^https:\/\/demo\.daily\.co\//);

  const token = await provider.createMeetingToken({
    roomName,
    expiresAt: 1_900_000_300,
    isOwner: true,
    participantName: "Clinician",
  });
  assert.equal(token, "mocked-token");
  await provider.closeRoom(roomName);

  const roomRequest = JSON.parse(String(requests[0].init.body)) as {
    privacy: string;
    name: string;
    properties: Record<string, unknown>;
  };
  assert.equal(roomRequest.privacy, "private");
  assert.equal(roomRequest.name, roomName);
  assert.equal(roomRequest.properties.enable_knocking, false);
  assert.deepEqual(roomRequest.properties.enable_recording, []);
  assert.equal(roomRequest.properties.enable_recording_ui, false);
  assert.equal(roomRequest.properties.max_participants, 2);

  const tokenRequest = JSON.parse(String(requests[1].init.body)) as {
    properties: Record<string, unknown>;
  };
  assert.equal(tokenRequest.properties.room_name, roomName);
  assert.equal(tokenRequest.properties.is_owner, true);
  assert.equal(tokenRequest.properties.user_name, "Clinician");
  assert.deepEqual(tokenRequest.properties.enable_recording, []);
  assert.equal(tokenRequest.properties.enable_recording_ui, false);
  assert.match(String(tokenRequest.properties.user_id), /^[0-9a-f-]{36}$/);
  assert.equal(requests[0].init.headers && new Headers(requests[0].init.headers).get("authorization"), "Bearer server-only-key");
  assert.equal(requests[2].init.method, "DELETE");
});

test("Daily room creation safely reuses the same private room after a duplicate response", async () => {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (requests.length === 1) {
      return new Response(JSON.stringify({ error: "duplicate room" }), { status: 400 });
    }
    return new Response(
      JSON.stringify({
        name: "prc-retry-room",
        url: "https://demo.daily.co/prc-retry-room",
        privacy: "private",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const room = await createDailyProvider("server-only-key", fetcher).createPrivateRoom(
    "prc-retry-room",
    1_900_000_000,
  );

  assert.equal(room.name, "prc-retry-room");
  assert.equal(requests.length, 2);
  assert.match(requests[1], /\/rooms\/prc-retry-room$/);
});

test("Daily expired private room is deleted and recreated with the same room name", async () => {
  const methods: string[] = [];
  const roomName = "prc-expired-room";
  const fetcher: typeof fetch = async (_input, init) => {
    methods.push(init?.method ?? "GET");
    if (methods.length === 1) return new Response(null, { status: 400 });
    if (methods.length === 2) {
      return new Response(
        JSON.stringify({
          name: roomName,
          url: `https://demo.daily.co/${roomName}`,
          privacy: "private",
          config: { exp: Math.floor(Date.now() / 1000) - 60 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (methods.length === 3) return new Response(null, { status: 200 });
    return new Response(
      JSON.stringify({
        name: roomName,
        url: `https://demo.daily.co/${roomName}`,
        privacy: "private",
        config: { exp: 1_900_000_000 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const room = await createDailyProvider("server-only-key", fetcher).createPrivateRoom(
    roomName,
    1_900_000_000,
  );

  assert.equal(room.name, roomName);
  assert.deepEqual(methods, ["POST", "GET", "DELETE", "POST"]);
});

test("Daily errors do not expose provider response bodies", async () => {
  const fetcher: typeof fetch = async () =>
    new Response(JSON.stringify({ error: "sensitive provider detail" }), { status: 503 });

  await assert.rejects(
    createDailyProvider("server-only-key", fetcher).createMeetingToken({
      roomName: "prc-private",
      expiresAt: 1_900_000_300,
      isOwner: false,
      participantName: "Patient",
    }),
    (error: unknown) => {
      assert.ok(error instanceof DailyProviderError);
      assert.equal(error.status, 503);
      assert.equal(error.message.includes("sensitive provider detail"), false);
      return true;
    },
  );
});
