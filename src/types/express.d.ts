export type UserRole = "user" | "operator" | "admin";

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      // JWT verify হওয়ার পরে user information এখানে থাকবে
      authUser?: AuthenticatedUser;
    }
  }
}

export {};