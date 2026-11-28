import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { DomainError } from "./domain.js";
import { beginHandlerWork } from "./test-work-tracker.js";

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
    if (process.env.NODE_ENV !== "test") {
      try {
        Promise.resolve(fn(req, res, next)).catch(next);
      } catch (error) {
        next(error);
      }
      return;
    }

    const endWork = beginHandlerWork();
    try {
      Promise.resolve(fn(req, res, next))
        .catch(next)
        .finally(endWork);
    } catch (error) {
      endWork();
      next(error);
    }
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

  // Centralized Prisma error handling
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2024") {
      console.error("[db-error] Connection pool timeout (P2024):", err.message);
      res.setHeader("Retry-After", "3");
      res.status(503).json({
        error: "Service is currently experiencing high load. Please retry in a few moments.",
      });
      return;
    }
    if (err.code === "P1008" || err.code === "P1017") {
      console.error(`[db-error] Database operation timed out / closed (${err.code}):`, err.message);
      res.status(503).json({
        error: "Database operation timed out. Please try again.",
      });
      return;
    }
  }

  if (err instanceof Prisma.PrismaClientInitializationError) {
    console.error(`[db-error] Database initialization error (${err.errorCode ?? "UNKNOWN"}):`, err.message);
    if (err.errorCode === "P1001") {
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error: "Database service temporarily unreachable. Please try again shortly.",
      });
      return;
    }
    res.status(503).json({
      error: "Database service temporarily unavailable. Please try again shortly.",
    });
    return;
  }

  console.error("Unhandled error:", err instanceof Error ? err.stack || err.message : err);
  res.status(500).json({ error: "Something went wrong" });
}
