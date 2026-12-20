import type { ErrorRequestHandler } from "express";

export const errorHandler: ErrorRequestHandler = (
  error,
  _request,
  response,
  next,
) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  // Sensitive error details client-কে পাঠানো হবে না
  console.error(
    "API error:",
    error instanceof Error ? error.name : "UnknownError",
  );

  response.status(500).json({
    success: false,
    message: "Internal server error.",
  });
};