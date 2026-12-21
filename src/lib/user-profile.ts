import { ObjectId } from "mongodb";
import { z } from "zod";

const optionalProfileText = (max: number) =>
  z.string().trim().max(max).nullable().optional();

export const userProfilePatchSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    bio: optionalProfileText(500),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9][0-9\s()-]{6,19}$/)
      .nullable()
      .optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "At least one profile field must be provided.",
  });

export interface UserProfileRecord {
  _id: ObjectId;
  name?: string;
  email?: string;
  image?: string;
  bio?: string;
  phone?: string;
}

export function serializeUserProfile(user: UserProfileRecord) {
  return {
    id: String(user._id),
    name: user.name ?? "",
    email: user.email ?? "",
    bio: user.bio ?? null,
    phone: user.phone ?? null,
    avatarUrl: user.image ?? null,
  };
}
