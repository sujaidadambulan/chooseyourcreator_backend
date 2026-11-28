import {
  ensurePostgres,
  LOCAL_TEST_DATABASE_URL,
  pushSchema,
  validateTestDatabaseTarget,
} from "./src/ensure-db.js";

export default async function setup() {
  // -------------------------------------------------------------------------
  // R-12: ALL validation runs BEFORE any environment mutation or database op.
  // Order: resolve mode & URL → validate → assert no bypass env → set env vars →
  //        start local postgres / verify staging → push schema (local only).
  // -------------------------------------------------------------------------

  const rawMode = process.env.TEST_DB_MODE?.trim().toLowerCase();
  const requestedMode = rawMode || "local";
  if (requestedMode !== "local" && requestedMode !== "staging") {
    throw new Error(
      `[vitest-safety] Invalid TEST_DB_MODE='${rawMode}'. Must be 'local' or 'staging'.`,
    );
  }

  // R-11: Assert ALLOW_DB_PUSH is not set
  if (process.env.ALLOW_DB_PUSH === "true") {
    throw new Error(
      "[vitest-safety] ALLOW_DB_PUSH=true is set. This flag is disallowed during " +
        "automated test setup. Unset ALLOW_DB_PUSH before running tests.",
    );
  }

  if (requestedMode === "local") {
    // Local mode explicitly ignores staging TEST_DATABASE_URL / DIRECT_DATABASE_URL from .env
    // and cannot silently fall back to Supabase or production.
    const localTestUrl = (process.env.LOCAL_TEST_DATABASE_URL ?? LOCAL_TEST_DATABASE_URL).trim();
    const validation = validateTestDatabaseTarget(localTestUrl, {
      directUrl: localTestUrl,
      expectedMode: "local",
    });

    if (!validation.ok || validation.mode !== "local") {
      throw new Error(
        `[vitest-safety] Local test database validation failed: ${validation.error ?? "unknown error"}. ` +
          "Local mode strictly requires 127.0.0.1:5433/drcollab_test and refuses remote hosts.",
      );
    }

    process.env.TEST_DB_MODE = "local";
    process.env.DATABASE_URL = localTestUrl;
    process.env.DIRECT_DATABASE_URL = localTestUrl;
    process.env.TEST_DATABASE_URL = localTestUrl;
    process.env.PORT = "4001";
    process.env.PAYMENTS_LIVE = "false";
    process.env.NODE_ENV = "test";

    console.log(
      "[vitest-safety] Selected LOCAL PostgreSQL integration-test mode " +
        "(host=127.0.0.1:5433, database=drcollab_test, schema=public). Remote Supabase access is disabled.",
    );

    await ensurePostgres();
    await pushSchema(localTestUrl, true);
    return;
  }

  // Dedicated staging database workflow (requires explicit TEST_DB_MODE=staging)
  const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim() ?? "";
  const directDatabaseUrl = process.env.DIRECT_DATABASE_URL?.trim();

  const validation = validateTestDatabaseTarget(testDatabaseUrl, {
    directUrl: directDatabaseUrl,
    expectedMode: "staging",
  });

  if (!validation.ok || validation.mode !== "staging") {
    throw new Error(
      `[vitest-safety] Target database validation failed: ${validation.error ?? "unknown error"}. ` +
        "Staging mode requires dedicated staging project 'mgabrcunayvbrbekuaxg' with schema='test_runner'.",
    );
  }

  process.env.TEST_DB_MODE = "staging";
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.DIRECT_DATABASE_URL = directDatabaseUrl!;
  process.env.PORT = "4001";
  process.env.PAYMENTS_LIVE = "false";
  process.env.NODE_ENV = "test";

  // Staging schema 'test_runner' must be pre-provisioned and migrated.
  // NEVER invoke ensurePostgres() or pushSchema() on staging.
  console.log(
    "[vitest-safety] Validated dedicated staging test target: " +
      "schema='test_runner' on project 'mgabrcunayvbrbekuaxg'. " +
      "Skipping local postgres launch and skipping remote pushSchema.",
  );
}
