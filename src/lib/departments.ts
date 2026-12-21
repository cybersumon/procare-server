import { ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

export const DEPARTMENT_COLLECTION = "departments";

const conditionKeywordsSchema = z
  .array(z.string().trim().min(1).max(80))
  .max(30)
  .refine(
    (keywords) => new Set(keywords.map((keyword) => keyword.toLowerCase())).size === keywords.length,
    "Condition keywords must be unique.",
  );

export const createDepartmentSchema = z
  .object({
    specialty: z.string().trim().min(2).max(80),
    conditionKeywords: conditionKeywordsSchema.default([]),
    active: z.boolean().default(true),
  })
  .strict();

export const updateDepartmentSchema = z
  .object({
    specialty: z.string().trim().min(2).max(80).optional(),
    conditionKeywords: conditionKeywordsSchema.optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .refine((fields) => Object.keys(fields).length > 0, {
    message: "At least one department field is required.",
  });

export const departmentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  active: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
});

export interface DepartmentDocument extends Document {
  _id: ObjectId;
  specialty: string;
  conditionKeywords: string[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function serializeDepartment(department: DepartmentDocument) {
  return {
    id: String(department._id),
    specialty: department.specialty,
    conditionKeywords: department.conditionKeywords,
    active: department.active,
    createdAt: department.createdAt,
    updatedAt: department.updatedAt,
  };
}

let departmentIndexesPromise: Promise<void> | undefined;

export function ensureDepartmentIndexes(db: Db): Promise<void> {
  departmentIndexesPromise ??= db
    .collection(DEPARTMENT_COLLECTION)
    .createIndex(
      { specialty: 1 },
      { unique: true, collation: { locale: "en", strength: 2 } },
    )
    .then(() => undefined)
    .catch((error: unknown) => {
      departmentIndexesPromise = undefined;
      throw error;
    });

  return departmentIndexesPromise;
}
