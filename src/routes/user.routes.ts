import { Router } from "express";

import { requireAuth } from "../middleware/auth.middleware.js";
import { requireRole } from "../middleware/role.middleware.js";

const router = Router();

// সকল authenticated user নিজের profile দেখতে পারবে
router.get("/me", requireAuth, (request, response) => {
  response.status(200).json({
    success: true,
    data: request.authUser,
  });
});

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