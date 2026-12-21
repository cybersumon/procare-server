import { MongoServerError, ObjectId, type Db, type Document } from "mongodb";
import { z } from "zod";

export const REVIEW_COLLECTION = "reviews";

export const reviewSubmissionSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    feedback: z.string().trim().min(3).max(1000),
  })
  .strict();

export const publicReviewQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export interface PublicReviewDocument extends Document {
  _id: ObjectId;
  rating: number;
  feedback: string;
  createdAt: Date;
}

export class ReviewAppointmentNotFoundError extends Error {
  constructor() {
    super("Appointment not found.");
    this.name = "ReviewAppointmentNotFoundError";
  }
}

export class ReviewAppointmentNotOwnedError extends Error {
  constructor() {
    super("Only the appointment owner can submit a review.");
    this.name = "ReviewAppointmentNotOwnedError";
  }
}

export class ReviewAppointmentIncompleteError extends Error {
  constructor() {
    super("Only completed appointments can be reviewed.");
    this.name = "ReviewAppointmentIncompleteError";
  }
}

export class DuplicateAppointmentReviewError extends Error {
  constructor() {
    super("An appointment can only be reviewed once.");
    this.name = "DuplicateAppointmentReviewError";
  }
}

let reviewIndexesPromise: Promise<void> | undefined;

export function ensureReviewIndexes(db: Db): Promise<void> {
  reviewIndexesPromise ??= Promise.all([
    db.collection(REVIEW_COLLECTION).createIndex({ appointmentId: 1 }, { unique: true }),
    db.collection(REVIEW_COLLECTION).createIndex({ doctorId: 1, createdAt: -1, _id: -1 }),
  ])
    .then(() => undefined)
    .catch((error: unknown) => {
      reviewIndexesPromise = undefined;
      throw error;
    });

  return reviewIndexesPromise;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    (error instanceof MongoServerError && error.code === 11000) ||
    (error instanceof Error && "code" in error && error.code === 11000)
  );
}

export function serializePublicReview(review: PublicReviewDocument) {
  return {
    id: String(review._id),
    rating: review.rating,
    feedback: review.feedback,
    createdAt: review.createdAt,
  };
}

export async function submitAppointmentReview(
  db: Db,
  appointmentId: ObjectId,
  patientId: ObjectId,
  input: z.infer<typeof reviewSubmissionSchema>,
) {
  await ensureReviewIndexes(db);

  const appointment = await db.collection("appointments").findOne(
    { _id: appointmentId },
    { projection: { patientId: 1, doctorId: 1, status: 1 } },
  );
  if (!appointment) throw new ReviewAppointmentNotFoundError();
  if (!(appointment.patientId instanceof ObjectId) || !appointment.patientId.equals(patientId)) {
    throw new ReviewAppointmentNotOwnedError();
  }
  if (appointment.status !== "completed") throw new ReviewAppointmentIncompleteError();
  if (!(appointment.doctorId instanceof ObjectId)) {
    throw new Error("Completed appointment is missing a valid doctor ID.");
  }

  const review = {
    appointmentId,
    patientId,
    doctorId: appointment.doctorId,
    rating: input.rating,
    feedback: input.feedback,
    createdAt: new Date(),
  };

  try {
    const result = await db.collection(REVIEW_COLLECTION).insertOne(review);
    return serializePublicReview({ _id: result.insertedId, ...review });
  } catch (error) {
    if (isDuplicateKeyError(error)) throw new DuplicateAppointmentReviewError();
    throw error;
  }
}
