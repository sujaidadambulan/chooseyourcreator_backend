import { performance } from "node:perf_hooks";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { allowedOrigins, config } from "./config.js";
import { errorHandler } from "./http.js";
import { beginRequestWork } from "./test-work-tracker.js";
import { agreementRouter } from "./routes/agreements.js";
import { applicationRouter, campaignRouter, invitationRouter, workRouter } from "./routes/campaigns.js";
import { authRouter } from "./routes/auth.js";
import { discoveryRouter } from "./routes/discovery.js";
import { fileRouter } from "./routes/files.js";
import { messageRouter } from "./routes/messages.js";
import { paymentRouter, paymentWebhook } from "./routes/payments.js";
import { performancePaymentRouter } from "./routes/performance-payments.js";
import { brandRouter, creatorRouter } from "./routes/profiles.js";
import { submissionRouter } from "./routes/submissions.js";
import { notificationRouter } from "./routes/notifications.js";
import { adminRouter } from "./routes/admin.js";
import { collaborationRouter } from "./routes/collaborations.js";
import { contactRouter } from "./routes/contact.js";

// ---------------------------------------------------------------------------
// Path sanitizer — PERF-04
// Prevents raw dynamic IDs (CUIDs, UUIDs, ObjectIDs, numeric IDs, etc.) from
// appearing in performance logs.  Two-tier strategy:
//   1. Match against an explicit allowlist of known route templates.
//   2. Fall back to a segment-level allowlist; unrecognised segments → ":id".
// Never returns raw req.path.  Never includes query strings.
// ---------------------------------------------------------------------------
const KNOWN_API_ROUTE_TEMPLATES: Array<{ pattern: RegExp; template: string }> = [
  // conversations
  { pattern: /^\/api\/conversations\/[^/]+\/messages(?:\/.*)?$/, template: "/api/conversations/:id/messages" },
  { pattern: /^\/api\/conversations\/[^/]+$/, template: "/api/conversations/:id" },
  { pattern: /^\/api\/conversations$/, template: "/api/conversations" },
  // payments
  { pattern: /^\/api\/payments\/initial$/, template: "/api/payments/initial" },
  { pattern: /^\/api\/payments\/webhook$/, template: "/api/payments/webhook" },
  { pattern: /^\/api\/payments\/release-request\/[^/]+$/, template: "/api/payments/release-request/:id" },
  { pattern: /^\/api\/payments\/release\/[^/]+$/, template: "/api/payments/release/:id" },
  { pattern: /^\/api\/payments$/, template: "/api/payments" },
  // campaigns & applications
  { pattern: /^\/api\/campaigns\/[^/]+\/applications$/, template: "/api/campaigns/:id/applications" },
  { pattern: /^\/api\/campaigns\/[^/]+$/, template: "/api/campaigns/:id" },
  { pattern: /^\/api\/campaigns$/, template: "/api/campaigns" },
  // submissions
  { pattern: /^\/api\/submissions\/[^/]+$/, template: "/api/submissions/:id" },
  { pattern: /^\/api\/submissions$/, template: "/api/submissions" },
  // agreements
  { pattern: /^\/api\/agreements\/[^/]+$/, template: "/api/agreements/:id" },
  { pattern: /^\/api\/agreements$/, template: "/api/agreements" },
  // collaborations
  { pattern: /^\/api\/collaborations\/[^/]+$/, template: "/api/collaborations/:id" },
  { pattern: /^\/api\/collaborations$/, template: "/api/collaborations" },
  // invitations
  { pattern: /^\/api\/invitations\/[^/]+$/, template: "/api/invitations/:id" },
  { pattern: /^\/api\/invitations$/, template: "/api/invitations" },
  // performance-payments
  { pattern: /^\/api\/performance-payments(?:\/.*)?$/, template: "/api/performance-payments" },
  // notifications
  { pattern: /^\/api\/notifications$/, template: "/api/notifications" },
  // profiles
  { pattern: /^\/api\/brand(?:\/.*)?$/, template: "/api/brand" },
  { pattern: /^\/api\/creator(?:\/.*)?$/, template: "/api/creator" },
  // auth
  { pattern: /^\/api\/auth(?:\/.*)?$/, template: "/api/auth" },
  // admin
  { pattern: /^\/api\/admin(?:\/.*)?$/, template: "/api/admin" },
  // files
  { pattern: /^\/api\/files(?:\/.*)?$/, template: "/api/files" },
  // contact
  { pattern: /^\/api\/contact$/, template: "/api/contact" },
  // health
  { pattern: /^\/api\/health$/, template: "/api/health" },
  // exact /api root
  { pattern: /^\/api$/, template: "/api" },
];

const ALLOWED_STATIC_SEGMENTS = new Set([
  "api", "v1", "v2", "auth", "health", "contact",
  "campaigns", "conversations", "messages",
  "payments", "submissions", "agreements", "notifications",
  "collaborations", "invitations", "applications", "discovery",
  "files", "brand", "creator", "work", "logo", "banner", "avatar",
  "webhook", "initial", "release", "release-request",
  "admin", "performance-payments",
]);

// R-04: Named null-return sentinel replaces the magic "/api/:unknown" string.
// sanitizePath() returns null for every path that must NOT be logged.
// A null return is structurally impossible to confuse with a valid route template.
function sanitizePath(rawPath: string): string | null {
  try {
    if (typeof rawPath !== "string") return null;
    // R-01: req.path from Express is already decoded — do NOT call decodeURIComponent
    // again.  A second decode would collapse a double-encoded "%252F" into "/" and
    // could cause encoded-slash segments to be mis-identified as path delimiters.
    //
    // R-02: req.path never contains "?" or "#" (Express strips them before setting
    // req.path), but we split defensively in case rawPath is overridden by other
    // middleware.
    const pathWithoutQuery = rawPath.split(/[?#]/)[0] ?? "";
    // Collapse duplicate slashes and strip trailing slash.
    // R-03: An empty string after stripping collapses to "/" which is correctly
    // rejected by the /api boundary below — it is never logged.
    const normalized = pathWithoutQuery.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
    // Hard API boundary: only /api (exact) and /api/* are performance-logged.
    // /apix, /api-test, /apiv2, etc. all fail this check and return null.
    if (normalized !== "/api" && !normalized.startsWith("/api/")) return null;
    // Tier 1 — explicit route template match (most specific first).
    for (const route of KNOWN_API_ROUTE_TEMPLATES) {
      if (route.pattern.test(normalized)) return route.template;
    }
    // Tier 2 — conservative segment-level fallback.
    // R-08: Unknown /api/* routes are logged with dynamic segments replaced by :id.
    // No raw user-supplied value ever appears in the output.
    const segments = normalized.split("/").filter(Boolean);
    return "/" + segments.map(s => ALLOWED_STATIC_SEGMENTS.has(s.toLowerCase()) ? s.toLowerCase() : ":id").join("/");
  } catch {
    // Fail closed — never log on any unexpected error.
    return null;
  }
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  if (process.env.NODE_ENV === "test") {
    // Tracks HTTP request lifecycle only (finish/close) before Multer and other
    // async request middleware; does not prove detached background work finished.
    app.use((_req, res, next) => {
      const endRequest = beginRequestWork();
      res.once("finish", endRequest);
      res.once("close", endRequest);
      next();
    });
  }
  app.use((req, res, next) => {
    (req as any)._perfStart = performance.now();
    res.on("finish", () => {
      // sanitizePath() returns null for every path that must not be logged.
      // It never returns raw req.path and never includes query strings.
      const safePath = sanitizePath(req.path);
      if (safePath === null) return; // non-API route or sanitization failed — skip

      // R-06: Validate req.method against a strict uppercase-letter allowlist.
      // Express normalises method to uppercase, but custom HTTP methods can contain
      // arbitrary characters (including newlines) that would cause log injection.
      const safeMethod = /^[A-Z]{1,10}$/.test(req.method) ? req.method : "INVALID";

      const start = (req as any)._perfStart;
      const total = typeof start === "number" ? Math.round(performance.now() - start) : 0;
      const auth = (req as any)._perfAuthMs;
      const authPart = typeof auth === "number" ? ` auth=${auth}ms` : "";

      // R-07: Validate _perfBreakdown before logging.
      // Strip non-printable ASCII characters and cap at 200 chars so that
      // application-generated breakdown strings cannot carry user-controlled data
      // into the performance log even if a route handler accidentally serialises one.
      const rawBreakdown = (req as any)._perfBreakdown;
      const breakdownPart = typeof rawBreakdown === "string"
        ? ` ${rawBreakdown.replace(/[^\x20-\x7E]/g, "").slice(0, 200)}`
        : "";

      console.log(`[perf] ${safeMethod} ${safePath} status=${res.statusCode} total=${total}ms${authPart}${breakdownPart}`);
    });
    next();
  });
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.use(
    cors({
      origin: (origin, callback) => {
        // Non-browser clients (health checks, webhooks, server-side) often omit Origin.
        if (!origin) return callback(null, true);

        const normalized = origin.replace(/\/+$/, "");
        if (allowedOrigins.includes("*")) return callback(null, true);
        if (allowedOrigins.includes(normalized)) return callback(null, true);

        if (!config.isProduction && (normalized.includes("localhost") || normalized.includes("127.0.0.1"))) {
          return callback(null, true);
        }

        callback(null, false);
      },
      credentials: true,
    }),
  );
  app.post("/api/payments/webhook", express.raw({ type: "application/json" }), paymentWebhook);
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  if (process.env.NODE_ENV !== "test") {
    app.use(
      "/api/auth",
      rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 60,
        standardHeaders: true,
        legacyHeaders: false,
      }),
    );
    app.use(
      "/api/contact",
      rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 10,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: "Too many contact requests. Please try again later." },
      }),
    );
    const uploadLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many upload requests. Please try again later." },
    });
    app.use("/api/brand/logo", uploadLimiter);
    app.use("/api/brand/banner", uploadLimiter);
    app.use("/api/creator/avatar", uploadLimiter);
    app.use("/api/creator/banner", uploadLimiter);
    app.use("/api/submissions", uploadLimiter);
  }
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/api/auth", authRouter);
  app.use("/api/brand", brandRouter);
  app.use("/api/creator", creatorRouter);
  app.use("/api/creator", workRouter);
  app.use("/api", discoveryRouter);
  app.use("/api/campaigns", campaignRouter);
  app.use("/api/collaborations", collaborationRouter);
  app.use("/api", applicationRouter);
  app.use("/api/invitations", invitationRouter);
  app.use("/api/conversations", messageRouter);
  app.use("/api/agreements", agreementRouter);
  app.use("/api/payments", paymentRouter);
  app.use("/api/performance-payments", performancePaymentRouter);
  app.use("/api/submissions", submissionRouter);
  app.use("/api/notifications", notificationRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/contact", contactRouter);
  app.use("/api/files", fileRouter);
  app.use(errorHandler);
  return app;
}
