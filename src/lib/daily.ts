import { randomUUID } from "node:crypto";

import { z } from "zod";

const DAILY_API_BASE_URL = "https://api.daily.co/v1";
const REQUEST_TIMEOUT_MS = 10_000;

const dailyRoomSchema = z
  .object({
    name: z.string().min(1),
    url: z.string().url().refine((value) => value.startsWith("https://")),
    privacy: z.literal("private"),
    config: z
      .object({ exp: z.number().int().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const dailyTokenSchema = z.object({ token: z.string().min(1) });

export class DailyProviderError extends Error {
  constructor(readonly status?: number) {
    super("Daily meeting provider request failed.");
    this.name = "DailyProviderError";
  }
}

export interface DailyRoom {
  name: string;
  url: string;
  expiresAt?: number;
}

export interface DailyProvider {
  createPrivateRoom(name: string, expiresAt: number): Promise<DailyRoom>;
  createMeetingToken(input: {
    roomName: string;
    expiresAt: number;
    isOwner: boolean;
    participantName: "Clinician" | "Patient";
  }): Promise<string>;
  closeRoom(name: string): Promise<void>;
}

export function createDailyProvider(
  apiKey: string,
  fetcher: typeof fetch = fetch,
): DailyProvider {
  async function send(
    path: string,
    method: "DELETE" | "GET" | "POST",
    body?: Record<string, unknown>,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetcher(`${DAILY_API_BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new DailyProviderError();
    }

    if (!response.ok) {
      throw new DailyProviderError(response.status);
    }
    return response;
  }

  async function readJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new DailyProviderError(response.status);
    }
  }

  async function getPrivateRoom(name: string): Promise<DailyRoom> {
    const response = await send(`/rooms/${encodeURIComponent(name)}`, "GET");
    const parsed = dailyRoomSchema.safeParse(await readJson(response));
    if (!parsed.success || parsed.data.name !== name) throw new DailyProviderError(response.status);
    return {
      name: parsed.data.name,
      url: parsed.data.url,
      ...(parsed.data.config?.exp !== undefined ? { expiresAt: parsed.data.config.exp } : {}),
    };
  }

  async function createRoom(name: string, expiresAt: number): Promise<DailyRoom> {
    const response = await send("/rooms", "POST", {
      name,
      privacy: "private",
      properties: {
        exp: expiresAt,
        eject_at_room_exp: true,
        enable_knocking: false,
        enable_recording: [],
        enable_recording_ui: false,
        max_participants: 2,
      },
    });
    const parsed = dailyRoomSchema.safeParse(await readJson(response));
    if (!parsed.success || parsed.data.name !== name) {
      throw new DailyProviderError(response.status);
    }
    return {
      name: parsed.data.name,
      url: parsed.data.url,
      ...(parsed.data.config?.exp !== undefined ? { expiresAt: parsed.data.config.exp } : {}),
    };
  }

  async function closeRoom(name: string): Promise<void> {
    try {
      await send(`/rooms/${encodeURIComponent(name)}`, "DELETE");
    } catch (error) {
      if (!(error instanceof DailyProviderError) || error.status !== 404) throw error;
    }
  }

  return {
    async createPrivateRoom(name, expiresAt) {
      try {
        return await createRoom(name, expiresAt);
      } catch (error) {
        if (
          !(error instanceof DailyProviderError) ||
          (error.status !== 400 && error.status !== 409)
        ) {
          throw error;
        }
        let existing: DailyRoom;
        try {
          existing = await getPrivateRoom(name);
        } catch (lookupError) {
          if (!(lookupError instanceof DailyProviderError) || lookupError.status !== 404) {
            throw lookupError;
          }
          return createRoom(name, expiresAt);
        }
        if (existing.expiresAt !== undefined && existing.expiresAt <= Math.floor(Date.now() / 1000)) {
          await closeRoom(name);
          return createRoom(name, expiresAt);
        }
        return existing;
      }
    },

    async createMeetingToken({ roomName, expiresAt, isOwner, participantName }) {
      const response = await send("/meeting-tokens", "POST", {
        properties: {
          room_name: roomName,
          exp: expiresAt,
          is_owner: isOwner,
          user_name: participantName,
          user_id: randomUUID(),
          enable_recording: [],
          enable_recording_ui: false,
        },
      });
      const parsed = dailyTokenSchema.safeParse(await readJson(response));
      if (!parsed.success) throw new DailyProviderError(response.status);
      return parsed.data.token;
    },

    closeRoom,
  };
}
