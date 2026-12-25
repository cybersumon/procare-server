import { ObjectId } from "mongodb";
import { z } from "zod";

/**
 * Admin-only operator account provisioning।
 * Better Auth-এর internalAdapter দিয়ে user + credential account তৈরি হয়,
 * যাতে password hashing ও schema Better Auth-এর নিজের নিয়মেই থাকে।
 */
export const createOperatorSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().toLowerCase().email().max(254),
    password: z
      .string()
      .min(8, "Password must be at least 8 characters.")
      .max(128, "Password is too long.")
      .regex(/[A-Z]/, "Password must include an uppercase letter.")
      .regex(/[a-z]/, "Password must include a lowercase letter."),
  })
  .strict();

export type CreateOperatorInput = z.infer<typeof createOperatorSchema>;

export interface OperatorProvisioningAdapter {
  hashPassword(password: string): Promise<string>;
  createUser(user: {
    id: string;
    email: string;
    name: string;
    image: null;
    emailVerified: true;
    role: "operator";
    accountStatus: "active";
    tokenVersion: 0;
  }): Promise<{ id: string }>;
  linkCredentialAccount(account: {
    userId: string;
    accountId: string;
    providerId: "credential";
    password: string;
  }): Promise<unknown>;
  deleteUser(userId: string): Promise<void>;
}

export class OperatorEmailConflictError extends Error {
  constructor() {
    super("An account with this email already exists.");
    this.name = "OperatorEmailConflictError";
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}

/**
 * Operator তৈরি করে। Credential account তৈরি ব্যর্থ হলে তৈরি হওয়া user মুছে ফেলা হয়,
 * যাতে অসম্পূর্ণ (password ছাড়া) account থেকে না যায়।
 */
export async function provisionOperatorAccount(
  adapter: OperatorProvisioningAdapter,
  input: CreateOperatorInput,
): Promise<{ id: string; name: string; email: string; role: "operator" }> {
  const userId = new ObjectId().toHexString();
  const passwordHash = await adapter.hashPassword(input.password);

  try {
    await adapter.createUser({
      id: userId,
      email: input.email,
      name: input.name,
      image: null,
      emailVerified: true,
      role: "operator",
      accountStatus: "active",
      tokenVersion: 0,
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) throw new OperatorEmailConflictError();
    throw error;
  }

  try {
    await adapter.linkCredentialAccount({
      userId,
      accountId: userId,
      providerId: "credential",
      password: passwordHash,
    });
  } catch (error) {
    // Rollback — credential ছাড়া অসম্পূর্ণ user রাখা যাবে না।
    try {
      await adapter.deleteUser(userId);
    } catch {
      // Rollback ব্যর্থ হলেও মূল error-ই রিপোর্ট করি।
    }
    if (isDuplicateKeyError(error)) throw new OperatorEmailConflictError();
    throw error;
  }

  return { id: userId, name: input.name, email: input.email, role: "operator" };
}
