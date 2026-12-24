import { Router } from "express";

import { getMongoConnection } from "../config/database.js";
import { getPublicHomepage } from "../lib/homepage.js";

export interface HomepageRouteDeps {
  getMongoConnection: typeof getMongoConnection;
}

/**
 * Homepage route factory — DB connection inject করা যায়, যাতে isolated test
 * controlled in-memory DB দিয়ে চলে ও কোনো real MongoDB connection তৈরি না হয়।
 * Production router নিচে আগের মতোই default dependency ব্যবহার করে।
 */
export function createHomepageRouter(deps: HomepageRouteDeps): Router {
  const router = Router();
  const getConnection = deps.getMongoConnection;

  // Public homepage — curated hero/featured doctors, facilities, specialties, statistics ও testimonials।
  router.get("/", async (_request, response, next) => {
    try {
      const { db } = await getConnection();
      const data = await getPublicHomepage(db);
      response.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export default createHomepageRouter({ getMongoConnection });
