import express, { Router, type RequestHandler } from "express";
import { ObjectId, type Db } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  avatarUploadRateLimit,
  imageBodyErrorHandler,
  MAX_AVATAR_BYTES,
} from "../lib/avatar.js";
import { DOCTOR_COLLECTION } from "../lib/doctor-verification.js";
import { uploadRequestImage } from "../lib/image-upload.js";
import {
  normalizePatientMedicalProfile,
  patientMedicalProfilePatchSchema,
} from "../lib/patient-medical-profile.js";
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

/**
 * Doctor account-এর avatar আপলোড সফল হলে doctor_profiles.avatarUrl-ও একই image-এ sync করে।
 * doctor_profiles.userId → user._id relationship ব্যবহার করে; non-doctor account-এ কিছুই করে না।
 */
export async function syncDoctorAvatar(
  db: Db,
  userId: ObjectId,
  role: unknown,
  avatarUrl: string,
): Promise<void> {
  if (role !== "doctor") return;
  await db.collection(DOCTOR_COLLECTION).updateOne(
    { userId },
    { $set: { avatarUrl, updatedAt: new Date() } },
  );
}

const uploadAvatarHandler: RequestHandler = async (request, response, next) => {
  try {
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

    // আপলোড ব্যর্থ হলে DB-তে আগের image অপরিবর্তিত থাকে।
    const uploaded = await uploadRequestImage(request);
    if (!uploaded.ok) {
      response.status(uploaded.status).json({ success: false, message: uploaded.message });
      return;
    }

    const updatedUser = await users.findOneAndUpdate(
      { _id: new ObjectId(userId) },
      { $set: { image: uploaded.url, updatedAt: new Date() } },
      {
        // role projection-এ রাখি, যাতে doctor avatar sync সঠিকভাবে কাজ করে।
        projection: { name: 1, email: 1, image: 1, bio: 1, phone: 1, role: 1 },
        returnDocument: "after",
      },
    );
    if (!updatedUser) {
      response.status(404).json({ success: false, message: "User account not found." });
      return;
    }

    // Doctor account হলে doctor profile-এর avatarUrl-ও একই image-এ sync করি,
    // যাতে directory/homepage/profile সব জায়গায় একই ছবি দেখায়।
    await syncDoctorAvatar(db, new ObjectId(userId), updatedUser.role, uploaded.url);

    response.json({ success: true, data: serializeUserProfile(updatedUser) });
  } catch (error) {
    next(error);
  }
};

router.post(
  "/me/avatar",
  privateNoStore,
  requireAuth,
  avatarUploadRateLimit,
  express.raw({ type: "*/*", limit: MAX_AVATAR_BYTES }),
  uploadAvatarHandler,
  imageBodyErrorHandler,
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