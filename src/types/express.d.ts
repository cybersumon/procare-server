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
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

export {};