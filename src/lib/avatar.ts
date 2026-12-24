import type { ErrorRequestHandler, RequestHandler } from "express";
import { z } from "zod";

import {
  createAccountRateLimitPolicy,
  createRateLimitMiddleware,
  getConfiguredRateLimitConfig,
} from "./rate-limits.js";

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const ALLOWED_AVATAR_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

export type AvatarMimeType = (typeof ALLOWED_AVATAR_MIME_TYPES)[number];

export function parseAvatarMimeType(contentType: string): AvatarMimeType | null {
  return ALLOWED_AVATAR_MIME_TYPES.find((mimeType) => mimeType === contentType) ?? null;
}

export class InvalidAvatarError extends Error {
  constructor() {
    super("Image must be a JPEG, PNG, or WebP image no larger than 2 MiB.");
    this.name = "InvalidAvatarError";
  }
}

/** Avatar/photo/facility image upload-এর জন্য একই account-scoped rate limit। */
export const avatarUploadRateLimit: RequestHandler = createRateLimitMiddleware((request) =>
  createAccountRateLimitPolicy(
    request.authUser?.id,
    "avatar-upload",
    getConfiguredRateLimitConfig().avatarUpload,
  ),
);

/** Raw image body 2 MiB limit ছাড়ালে 413 ফেরত দেয়। */
export const imageBodyErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.too.large"
  ) {
    response.status(413).json({ success: false, message: "Image exceeds the 2 MiB limit." });
    return;
  }
  next(error);
};

export class AvatarProviderUnavailableError extends Error {
  constructor() {
    super("Avatar upload provider is unavailable.");
    this.name = "AvatarProviderUnavailableError";
  }
}

export function validateAvatarImage(value: unknown, contentType: string): asserts value is Buffer {
  if (!Buffer.isBuffer(value) || value.length === 0 || value.length > MAX_AVATAR_BYTES) {
    throw new InvalidAvatarError();
  }

  if (!parseAvatarMimeType(contentType)) {
    throw new InvalidAvatarError();
  }

  const isJpeg = contentType === "image/jpeg" && value.length >= 3 &&
    value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff;
  const isPng = contentType === "image/png" && value.length >= 8 &&
    value.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = contentType === "image/webp" && value.length >= 12 &&
    value.toString("ascii", 0, 4) === "RIFF" &&
    value.toString("ascii", 8, 12) === "WEBP";

  if (!isJpeg && !isPng && !isWebp) throw new InvalidAvatarError();
}

const imgbbResponseSchema = z.object({
  success: z.boolean().optional(),
  data: z.object({ display_url: z.string().optional() }).optional(),
});

export async function uploadAvatarToImgBB(
  image: Buffer,
  mimeType: AvatarMimeType,
  apiKey: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  validateAvatarImage(image, mimeType);
  const endpoint = new URL("https://api.imgbb.com/1/upload");
  endpoint.searchParams.set("key", apiKey);
  const form = new FormData();
  form.set("image", image.toString("base64"));

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AvatarProviderUnavailableError();
  }

  if (!response.ok) throw new AvatarProviderUnavailableError();

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    throw new AvatarProviderUnavailableError();
  }

  const parsedBody = imgbbResponseSchema.safeParse(responseBody);
  const displayUrl = parsedBody.success ? parsedBody.data.data?.display_url : undefined;
  if (!parsedBody.success || parsedBody.data.success !== true || typeof displayUrl !== "string") {
    throw new AvatarProviderUnavailableError();
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(displayUrl);
  } catch {
    throw new AvatarProviderUnavailableError();
  }

  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "i.ibb.co") {
    throw new AvatarProviderUnavailableError();
  }

  return parsedUrl.toString();
}

