import type { RequestHandler } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { getAuthConfig } from "../config/env.js";
import { getDatabase } from "../config/database.js";
import { isEmailVerified } from "../lib/auth.js";
import { ObjectId } from "mongodb";

import type { UserRole } from "../types/express.js";

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

// Legacy user/token (undefined -> 0) নিরাপদে সামলে JWT-এর tokenVersion DB-এর সাথে মেলাই।
export function isTokenVersionValid(jwtTokenVersion: unknown, dbTokenVersion: unknown): boolean {
    if (jwtTokenVersion !== undefined && typeof jwtTokenVersion !== "number") {
        return false;
    }
    const tokenVersion = jwtTokenVersion ?? 0;
    const currentVersion = typeof dbTokenVersion === "number" ? dbTokenVersion : 0;
    return tokenVersion === currentVersion;
}

export const requireAuth: RequestHandler = async (
    request,
    response,
    next,
) => {
    const authorization = request.headers.authorization;

    // Bearer token আছে কি না পরীক্ষা
    if (!authorization?.startsWith("Bearer ")) {
        response.status(401).json({
            success: false,
            message: "Authentication required.",
        });
        return;
    }

    const token = authorization.slice(7).trim();

    let userId: string;
    let jwtTokenVersion: unknown;
    let jwtIssuedAt: number | undefined;

    try {
        const config = getAuthConfig();

        // Better Auth-এর public signing key ব্যবহার
        jwks ??= createRemoteJWKSet(
            new URL("/api/auth/jwks", config.BETTER_AUTH_URL),
        );

        // JWT signature, issuer, audience এবং expiry যাচাই
        const { payload } = await jwtVerify(token, jwks, {
            issuer: config.BETTER_AUTH_URL,
            audience: "procare-api",
            algorithms: ["EdDSA"],
            requiredClaims: ["sub", "iat", "exp"],
        });

        if (
            typeof payload.sub !== "string" ||
            !ObjectId.isValid(payload.sub)
        ) {
            throw new Error("Invalid user ID.");
        }

        userId = payload.sub;
        jwtTokenVersion = payload.tokenVersion;
        jwtIssuedAt = typeof payload.iat === "number" ? payload.iat : undefined;
    } catch {
        response.status(401).json({
            success: false,
            message: "Invalid or expired access token.",
        });
        return;
    }

    try {
        const db = await getDatabase();

        // সর্বশেষ role সরাসরি database থেকে যাচাই
        const user = await db.collection("user").findOne({
            _id: new ObjectId(userId),
        });

        if (!user || typeof user.email !== "string") {
            response.status(401).json({
                success: false,
                message: "User account not found.",
            });
            return;
        }

        if (!isEmailVerified(user)) {
            response.status(403).json({
                success: false,
                message: "Email verification required.",
            });
            return;
        }

        const allowedRoles: UserRole[] = [
            "user",
            "doctor",
            "operator",
            "admin",
        ];

        if (!allowedRoles.includes(user.role as UserRole)) {
            response.status(403).json({
                success: false,
                message: "Invalid user role.",
            });
            return;
        }
// পুরোনো user-দের accountStatus না থাকলে active ধরা হবে
const accountStatus = user.accountStatus ?? "active";

// Suspended অথবা invalid account protected API ব্যবহার করতে পারবে না
if (accountStatus !== "active") {
  response.status(403).json({
    success: false,
    message: "Your account is suspended or inactive.",
  });

  return;
}

if (!isTokenVersionValid(jwtTokenVersion, user.tokenVersion)) {
  response.status(401).json({
    success: false,
    message: "Access token has been revoked.",
  });
  return;
}

      request.authUser = {
  id: userId,
  email: user.email,
  role: user.role as UserRole,
  accountStatus: "active",
  issuedAt: jwtIssuedAt,
};

        next();
    } catch (error) {
        next(error);
    }
};