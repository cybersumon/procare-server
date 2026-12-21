import { Router, type RequestHandler } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  normalizePatientMedicalProfile,
  patientMedicalProfilePatchSchema,
} from "../lib/patient-medical-profile.js";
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