import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import { DomainError } from "./domain.js";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof DomainError) {
    res.status(400).json({ error: err.message });
    return;
  }
  if (err instanceof ZodError) {
    const message = err.issues[0]?.message ?? "Invalid input";
    res.status(400).json({ error: message });
    return;
  }
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "File too large. Maximum size allowed is exceeded." });
      return;
    }
    res.status(400).json({ error: `Upload error: ${err.message}` });
    return;
  }
  if (err instanceof Error && err.message.startsWith("Failed to upload to Supabase Storage")) {
    console.error(`[Upload Service Error] ${err.message}`);
    res.status(502).json({ error: "File upload service temporarily unavailable. Please try again." });
    return;
  }

  console.error("Unhandled error:", err instanceof Error ? err.stack || err.message : err);
  res.status(500).json({ error: "Something went wrong" });
}
