import { z } from "zod";

const bloodGroupSchema = z.enum(["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]);
const medicalListSchema = z.array(z.string().trim().min(1).max(200)).max(30);

export const patientMedicalProfilePatchSchema = z
  .object({
    bloodGroup: bloodGroupSchema.nullable().optional(),
    allergies: medicalListSchema.nullable().optional(),
    conditions: medicalListSchema.nullable().optional(),
    medicines: medicalListSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one medical profile field is required.",
  });

const storedMedicalProfileSchema = z
  .object({
    bloodGroup: bloodGroupSchema.optional(),
    allergies: medicalListSchema.optional(),
    conditions: medicalListSchema.optional(),
    medicines: medicalListSchema.optional(),
  })
  .strict();

export type PatientMedicalProfilePatch = z.infer<typeof patientMedicalProfilePatchSchema>;

export interface PatientMedicalProfile {
  bloodGroup: z.infer<typeof bloodGroupSchema> | null;
  allergies: string[];
  conditions: string[];
  medicines: string[];
}

export function normalizePatientMedicalProfile(value: unknown): PatientMedicalProfile {
  const parsed = storedMedicalProfileSchema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new Error("Stored patient medical profile is invalid.");
  }

  return {
    bloodGroup: parsed.data.bloodGroup ?? null,
    allergies: parsed.data.allergies ?? [],
    conditions: parsed.data.conditions ?? [],
    medicines: parsed.data.medicines ?? [],
  };
}
