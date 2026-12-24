import type { Request } from "express";

import { getImgBBApiKey } from "../config/env.js";
import {
  AvatarProviderUnavailableError,
  InvalidAvatarError,
  parseAvatarMimeType,
  uploadAvatarToImgBB,
  validateAvatarImage,
} from "./avatar.js";

export type ImageUploadOutcome =
  | { ok: true; url: string }
  | { ok: false; status: number; message: string };

/**
 * Raw image request body যাচাই করে ImgBB-তে আপলোড করে।
 * সব image upload route (profile, doctor, facility) একই validation ও provider guard ব্যবহার করে।
 * শুধু JPEG/PNG/WebP (<= 2 MiB) গ্রহণযোগ্য; medical document বা PDF কখনো নয়।
 */
export async function uploadRequestImage(request: Request): Promise<ImageUploadOutcome> {
  const contentType = request.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeType = parseAvatarMimeType(contentType);
  if (!mimeType) {
    return {
      ok: false,
      status: 415,
      message: "Only JPEG, PNG, and WebP images are accepted.",
    };
  }

  try {
    validateAvatarImage(request.body, mimeType);
  } catch (error) {
    if (error instanceof InvalidAvatarError) {
      return { ok: false, status: 400, message: error.message };
    }
    throw error;
  }

  const apiKey = getImgBBApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      message: "Image upload is temporarily unavailable.",
    };
  }

  try {
    const url = await uploadAvatarToImgBB(request.body, mimeType, apiKey);
    return { ok: true, url };
  } catch (error) {
    if (error instanceof AvatarProviderUnavailableError) {
      return {
        ok: false,
        status: 503,
        message: "Image upload failed. Please retry.",
      };
    }
    throw error;
  }
}
