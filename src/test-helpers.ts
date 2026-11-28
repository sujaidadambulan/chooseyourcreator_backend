/**
 * test-helpers.ts
 *
 * Shared utilities for Vitest integration tests.
 * NOT imported by production code.
 */

import { prisma } from "./db.js";
import { isLocalEmbeddedDb, validateTestDatabaseTarget } from "./ensure-db.js";
import { drainPendingApplicationWork } from "./test-work-tracker.js";

/**
 * The 20 application tables defined in Prisma schema and baseline migration.
 * _prisma_migrations is intentionally excluded.
 */
const APPLICATION_TABLES = [
  "Message",
  "Conversation",
  "PerformancePaymentRequest",
  "Agreement",
  "Submission",
  "Payment",
  "CreatorReview",
  "Collaboration",
  "Application",
  "Invitation",
  "Campaign",
  "Notification",
  "PhoneOtp",
  "PasswordReset",
  "EmailOtp",
  "Session",
  "CreatorProfile",
  "SocialAccount",
  "BrandProfile",
  "User",
] as const;

/**
 * Atomically truncates all 20 application tables in the verified test database.
 *
 * Safety guards (Phase 2B hardened):
 * 1. Strictly requires process.env.NODE_ENV === "test" before performing any action.
 * 2. Directly reuses validateTestDatabaseTarget from ensure-db.ts to verify the active
 *    target URL immediately before the TRUNCATE operation.
 * 3. Enforces that the target is either the dedicated staging Supabase project
 *    ("mgabrcunayvbrbekuaxg" with schema "test_runner") or an approved local test database (port 5433).
 * 4. Rejects production project ("chooseyourcreator"), unknown projects, or mismatched schemas.
 * 5. Uses a strict internal schema mapping based on the validated mode:
 *    - "staging" => "test_runner"
 *    - "local"   => "public"
 *    Never interpolates arbitrary, unvalidated, or environment-derived schema names.
 * 6. Executes a single atomic TRUNCATE statement across all 20 application tables.
 * 7. Excludes _prisma_migrations, uses no CASCADE, and resets identities safely.
 */
export async function cleanupTestDatabase(): Promise<void> {
  // Guard 1: Enforce NODE_ENV === "test"
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      `[cleanupTestDatabase] Refusing to run database cleanup: NODE_ENV must be 'test' (actual: '${process.env.NODE_ENV ?? "undefined"}')`
    );
  }

  // Guard 2: Identify the active database target used by Prisma
  const activeUrl = process.env.DATABASE_URL || process.env.TEST_DATABASE_URL;
  if (!activeUrl) {
    throw new Error(
      "[cleanupTestDatabase] No active database URL found in process.env.DATABASE_URL or process.env.TEST_DATABASE_URL"
    );
  }

  // Guard 3 & 4: Validate target using ensure-db.ts validator immediately before execution
  const rawMode = process.env.TEST_DB_MODE?.trim().toLowerCase();
  if (rawMode && rawMode !== "local" && rawMode !== "staging") {
    throw new Error(`[cleanupTestDatabase] Invalid TEST_DB_MODE '${rawMode}'`);
  }
  const expectedMode = rawMode === "local" || rawMode === "staging" ? rawMode : undefined;

  const validation = validateTestDatabaseTarget(activeUrl, {
    directUrl: process.env.DIRECT_DATABASE_URL,
    expectedMode,
  });

  if (!validation.ok) {
    throw new Error(
      `[cleanupTestDatabase] Target validation failed before TRUNCATE: ${validation.error}. ` +
        "Cleanup is strictly confined to local embedded PostgreSQL (port 5433, database 'drcollab_test') " +
        "or dedicated staging project 'mgabrcunayvbrbekuaxg' with schema='test_runner'.",
    );
  }

  // Guard 5: Select schema using strict internal mapping based on verified mode.
  // Staging uses "test_runner"; local embedded PostgreSQL uses "public".
  // Only these two hardcoded schema identifiers are accepted.
  let schema: "test_runner" | "public";
  if (validation.mode === "staging") {
    schema = "test_runner";
  } else if (validation.mode === "local") {
    if (!isLocalEmbeddedDb(activeUrl)) {
      throw new Error("[cleanupTestDatabase] Refusing local cleanup: active URL is not a local embedded host");
    }
    schema = "public";
  } else {
    throw new Error(
      `[cleanupTestDatabase] Unsupported database test mode: '${String(validation.mode)}'`,
    );
  }

  // Guard 6: Drain all tracked HTTP requests, async middlewares, handlers, and
  // Prisma operations before executing TRUNCATE. If draining fails or times out,
  // throw immediately and never execute TRUNCATE.
  await drainPendingApplicationWork(5000);

  // Guard 7 & 8: Execute atomic single-statement TRUNCATE on all 20 application tables
  const tableList = APPLICATION_TABLES.map((table) => `"${schema}"."${table}"`).join(",\n      ");

  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      ${tableList}
    RESTART IDENTITY
  `);
}
