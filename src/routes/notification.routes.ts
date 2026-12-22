import { Router } from "express";
import { ObjectId } from "mongodb";

import { getMongoConnection } from "../config/database.js";
import {
  clearNotifications,
  countUnreadNotifications,
  deleteNotification,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationListQuerySchema,
} from "../lib/notifications.js";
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
router.use(requireAuth, requireRole("user", "doctor", "operator"));

function getRecipientId(value: unknown): ObjectId | null {
  return typeof value === "string" && ObjectId.isValid(value)
    ? new ObjectId(value)
    : null;
}

router.get("/", async (request, response, next) => {
  try {
    const parsed = notificationListQuerySchema.safeParse(request.query);
    const recipientId = getRecipientId(request.authUser?.id);
    if (!parsed.success) {
      response.status(400).json({ success: false, message: "Invalid notification query." });
      return;
    }
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const result = await listNotifications(db, recipientId, parsed.data);
    response.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

router.get("/unread-count", async (request, response, next) => {
  try {
    const recipientId = getRecipientId(request.authUser?.id);
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    const count = await countUnreadNotifications(db, recipientId);
    response.json({ success: true, count });
  } catch (error) {
    next(error);
  }
});

router.patch("/read-all", async (request, response, next) => {
  try {
    const recipientId = getRecipientId(request.authUser?.id);
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    const modifiedCount = await markAllNotificationsRead(db, recipientId);
    response.json({ success: true, modifiedCount });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id/read", async (request, response, next) => {
  try {
    const id = request.params.id;
    const recipientId = getRecipientId(request.authUser?.id);
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid notification ID." });
      return;
    }
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const notification = await markNotificationRead(db, recipientId, new ObjectId(id));
    if (!notification) {
      response.status(404).json({ success: false, message: "Notification not found." });
      return;
    }
    response.json({ success: true, data: notification });
  } catch (error) {
    next(error);
  }
});

router.delete("/", async (request, response, next) => {
  try {
    const recipientId = getRecipientId(request.authUser?.id);
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }
    const { db } = await getMongoConnection();
    const deletedCount = await clearNotifications(db, recipientId);
    response.json({ success: true, deletedCount });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (request, response, next) => {
  try {
    const id = request.params.id;
    const recipientId = getRecipientId(request.authUser?.id);
    if (typeof id !== "string" || !ObjectId.isValid(id)) {
      response.status(400).json({ success: false, message: "Invalid notification ID." });
      return;
    }
    if (!recipientId) {
      response.status(401).json({ success: false, message: "Authentication required." });
      return;
    }

    const { db } = await getMongoConnection();
    const deleted = await deleteNotification(db, recipientId, new ObjectId(id));
    if (!deleted) {
      response.status(404).json({ success: false, message: "Notification not found." });
      return;
    }
    response.json({ success: true });
  } catch (error) {
    next(error);
  }
});

export default router;
