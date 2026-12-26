export type UserRole =
  | "user"
  | "doctor"
  | "operator"
  | "admin";

export type AccountStatus =
  | "active"
  | "suspended";

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  accountStatus: AccountStatus;
  /** JWT `iat` (seconds) — recent-authentication যাচাইয়ের জন্য। */
  issuedAt?: number;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

export {};