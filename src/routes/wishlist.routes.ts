import { Router, type Response } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  addWishlistDoctor,
  isDoctorWishlisted,
  listWishlistDoctors,
  removeWishlistDoctor,
  wishlistQuerySchema,
} from "../lib/wishlist.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

router.use((_request, response, next) => {
  response.set({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    Vary: "Authorization",
  });
  next();
});
router.use(requireAuth, requireRole("user"));

function getPatientId(value: unknown): ObjectId | null {
  return typeof value === "string" && ObjectId.isValid(value)
    ? new ObjectId(value)
    : null;
}

function getDoctorId(value: unknown, response: Response): ObjectId | null {
  if (typeof value === "string" && ObjectId.isValid(value)) {
    return new ObjectId(value);
  }
  response.status(400).json({ success: false, message: "Invalid doctor ID." });
  return null;
}

router.get("/", async (request, response, next) => {
  try {
    const parsed = wishlistQuerySchema.safeParse(request.query);
    const patientId = getPatientId(request.authUser?.id);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid wishlist query." });
      return;
    }
    if (!patientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const result = await listWishlistDoctors(db, patientId, parsed.data);
    response.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

router.get("/:doctorId/status", async (request, response, next) => {
  try {
    const patientId = getPatientId(request.authUser?.id);
    const doctorId = getDoctorId(request.params.doctorId, response);
    if (!doctorId) return;
    if (!patientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const isFavorite = await isDoctorWishlisted(db, patientId, doctorId);
    response.json({ success: true, isFavorite });
  } catch (error) {
    next(error);
  }
});

router.post("/:doctorId", async (request, response, next) => {
  try {
    const patientId = getPatientId(request.authUser?.id);
    const doctorId = getDoctorId(request.params.doctorId, response);
    if (!doctorId) return;
    if (!patientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const result = await addWishlistDoctor(db, patientId, doctorId);
    if (result === "ineligible") {
      response.status(404).json({ success: false, message: "Eligible doctor not found." });
      return;
    }

    response.status(result === "created" ? 201 : 200).json({
      success: true,
      isFavorite: true,
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/:doctorId", async (request, response, next) => {
  try {
    const patientId = getPatientId(request.authUser?.id);
    const doctorId = getDoctorId(request.params.doctorId, response);
    if (!doctorId) return;
    if (!patientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const removed = await removeWishlistDoctor(db, patientId, doctorId);
    response.json({ success: true, isFavorite: false, removed });
  } catch (error) {
    next(error);
  }
});

export default router;
