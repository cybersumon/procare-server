import type { RequestHandler } from "express";
import type { UserRole } from "../types/express.js";

export function requireRole(
  ...allowedRoles: UserRole[]
): RequestHandler {
  return (request, response, next) => {
    // Authentication হয়েছে কি না যাচাই
    if (!request.authUser) {
      response.status(401).json({
        success: false,
        message: "Authentication required.",
      });
      return;
    }

    // User-এর প্রয়োজনীয় permission আছে কি না যাচাই
    if (!allowedRoles.includes(request.authUser.role)) {
      response.status(403).json({
        success: false,
        message: "Access denied.",
      });
      return;
    }

    next();
  };
}