import express, { Router, type ErrorRequestHandler, type RequestHandler } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import { getImgBBApiKey } from "../config/env.js";
import {
  AvatarProviderUnavailableError,
  InvalidAvatarError,
  MAX_AVATAR_BYTES,
  parseAvatarMimeType,
  uploadAvatarToImgBB,
  validateAvatarImage,
} from "../lib/avatar.js";
import {
  normalizePatientMedicalProfile,
  patientMedicalProfilePatchSchema,
} from "../lib/patient-medical-profile.js";
import {
  createAccountRateLimitPolicy,
  createRateLimitMiddleware,
  getConfiguredRateLimitConfig,
} from "../lib/rate-limits.js";
import { serializeUserProfile, userProfilePatchSchema } from "../lib/user-profile.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();
const privateNoStore: RequestHandler = (_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
};

const avatarRateLimit = createRateLimitMiddleware((request) =>
  createAccountRateLimitPolicy(
    request.authUser?.id,
    "avatar-upload",
    getConfiguredRateLimitConfig().avatarUpload,
  ),
);

router.get(
  "/me/profile",
  privateNoStore,
  requireAuth,
  async (request, response, next) => {
    try {
      const userId = request.authUser?.id;
      if (!userId || !ObjectId.isValid(userId)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const { db } = await getMongoConnection();
      const user = await db.collection("user").findOne(
        { _id: new ObjectId(userId) },
        { projection: { name: 1, email: 1, image: 1, bio: 1, phone: 1 } },
      );
      if (!user) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      response.json({ success: true, data: serializeUserProfile(user) });
    } catch (error) {
      next(error);
    }
  },
);

router.patch(
  "/me/profile",
  privateNoStore,
  requireAuth,
  async (request, response, next) => {
    try {
      const parsed = userProfilePatchSchema.safeParse(request.body);
      const userId = request.authUser?.id;
      if (!parsed.success || !userId || !ObjectId.isValid(userId)) {
        response.status(400).json({ success: false, message: "Invalid profile update." });
        return;
      }

      const setFields: Record<string, unknown> = { updatedAt: new Date() };
      const unsetFields: Record<string, ""> = {};
      if (parsed.data.name !== undefined) setFields.name = parsed.data.name;
      if (parsed.data.bio !== undefined) {
        if (parsed.data.bio === null) unsetFields.bio = "";
        else setFields.bio = parsed.data.bio;
      }
      if (parsed.data.phone !== undefined) {
        if (parsed.data.phone === null) unsetFields.phone = "";
        else setFields.phone = parsed.data.phone;
      }

      const update: {
        $set: Record<string, unknown>;
        $unset?: Record<string, "">;
      } = { $set: setFields };
      if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields;

      const { db } = await getMongoConnection();
      const user = await db.collection("user").findOneAndUpdate(
        { _id: new ObjectId(userId) },
        update,
        {
          projection: { name: 1, email: 1, image: 1, bio: 1, phone: 1 },
          returnDocument: "after",
        },
      );
      if (!user) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      response.json({ success: true, data: serializeUserProfile(user) });
    } catch (error) {
      next(error);
    }
  },
);

const avatarBodyErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.too.large"
  ) {
    response.status(413).json({ success: false, message: "Avatar image exceeds the 2 MiB limit." });
    return;
  }
  next(error);
};

const uploadAvatarHandler: RequestHandler = async (request, response, next) => {
    try {
      const contentType = request.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      const mimeType = parseAvatarMimeType(contentType);
      if (!mimeType) {
        response.status(415).json({ success: false, message: "Only JPEG, PNG, and WebP avatars are accepted." });
        return;
      }

      try {
        validateAvatarImage(request.body, mimeType);
      } catch (error) {
        if (error instanceof InvalidAvatarError) {
          response.status(400).json({ success: false, message: error.message });
          return;
        }
        throw error;
      }

      const apiKey = getImgBBApiKey();
      if (!apiKey) {
        response.status(503).json({ success: false, message: "Avatar upload is temporarily unavailable." });
        return;
      }

      const userId = request.authUser?.id;
      if (!userId || !ObjectId.isValid(userId)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const { db } = await getMongoConnection();
      const users = db.collection("user");
      const userExists = await users.findOne(
        { _id: new ObjectId(userId) },
        { projection: { _id: 1 } },
      );
      if (!userExists) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      const avatarUrl = await uploadAvatarToImgBB(request.body, mimeType, apiKey);
      const updatedUser = await users.findOneAndUpdate(
        { _id: new ObjectId(userId) },
        { $set: { image: avatarUrl, updatedAt: new Date() } },
        {
          projection: { name: 1, email: 1, image: 1, bio: 1, phone: 1 },
          returnDocument: "after",
        },
      );
      if (!updatedUser) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      response.json({ success: true, data: serializeUserProfile(updatedUser) });
    } catch (error) {
      if (error instanceof AvatarProviderUnavailableError) {
        response.status(503).json({ success: false, message: "Avatar upload failed. Please retry." });
        return;
      }
      next(error);
    }
};

router.post(
  "/me/avatar",
  privateNoStore,
  requireAuth,
  avatarRateLimit,
  express.raw({ type: "*/*", limit: MAX_AVATAR_BYTES }),
  uploadAvatarHandler,
  avatarBodyErrorHandler,
);

// সকল authenticated user নিজের profile দেখতে পারবে
router.get("/me", requireAuth, (request, response) => {
  response.status(200).json({
    success: true,
    data: request.authUser,
  });
});

router.get(
  "/me/medical-profile",
  privateNoStore,
  requireAuth,
  requireRole("user"),
  async (request, response, next) => {
    try {
      const userId = request.authUser?.id;
      if (!userId || !ObjectId.isValid(userId)) {
        response.status(401).json({ success: false, message: "Authentication required." });
        return;
      }

      const { db } = await getMongoConnection();
      const user = await db.collection("user").findOne(
        { _id: new ObjectId(userId) },
        { projection: { medicalProfile: 1 } },
      );
      if (!user) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      response.json({
        success: true,
        data: normalizePatientMedicalProfile(user.medicalProfile),
      });
    } catch (error) {
      next(error);
    }
  },
);

router.patch(
  "/me/medical-profile",
  privateNoStore,
  requireAuth,
  requireRole("user"),
  async (request, response, next) => {
    try {
      const parsed = patientMedicalProfilePatchSchema.safeParse(request.body);
      const userId = request.authUser?.id;
      if (!parsed.success || !userId || !ObjectId.isValid(userId)) {
        response.status(400).json({ success: false, message: "Invalid medical profile update." });
        return;
      }

      const setFields: Record<string, unknown> = { updatedAt: new Date() };
      const unsetFields: Record<string, ""> = {};
      for (const [field, value] of Object.entries(parsed.data)) {
        if (value === undefined) continue;
        if (value === null) {
          unsetFields[`medicalProfile.${field}`] = "";
        } else {
          setFields[`medicalProfile.${field}`] = value;
        }
      }

      const update: {
        $set: Record<string, unknown>;
        $unset?: Record<string, "">;
      } = { $set: setFields };
      if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields;

      const { db } = await getMongoConnection();
      const updatedUser = await db.collection("user").findOneAndUpdate(
        { _id: new ObjectId(userId) },
        update,
        { projection: { medicalProfile: 1 }, returnDocument: "after" },
      );
      if (!updatedUser) {
        response.status(404).json({ success: false, message: "User account not found." });
        return;
      }

      response.json({
        success: true,
        data: normalizePatientMedicalProfile(updatedUser.medicalProfile),
      });
    } catch (error) {
      next(error);
    }
  },
);

// শুধুমাত্র operator access করতে পারবে
router.get(
  "/operator/check",
  requireAuth,
  requireRole("operator"),
  (_request, response) => {
    response.status(200).json({
      success: true,
      message: "Operator access granted.",
    });
  },
);

// শুধুমাত্র admin access করতে পারবে
router.get(
  "/admin/check",
  requireAuth,
  requireRole("admin"),
  (_request, response) => {
    response.status(200).json({
      success: true,
      message: "Admin access granted.",
    });
  },
);


// শুধুমাত্র Doctor এই API ব্যবহার করতে পারবে
router.get(
  "/doctor/check",
  requireAuth,
  requireRole("doctor"),
  (_request, response) => {
    response.status(200).json({
      success: true,
      message: "Doctor access granted.",
    });
  },
);

export default router;