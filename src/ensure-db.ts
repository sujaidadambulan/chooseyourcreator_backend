import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import { PrismaClient } from "@prisma/client";
import { prisma } from "./db.js";
import { apiRoot, config } from "./config.js";

const dataDir = path.join(os.homedir(), ".drcollab", "pgdata");

let starting: Promise<void> | null = null;

/**
 * Returns true only when `url` targets the local embedded PostgreSQL instance
 * on port 5433.  Uses URL parsing rather than substring matching so that:
 *   - port-prefix attacks (e.g. 54330) are rejected — only exact port 5433 passes.
 *   - query-parameter / fragment injection is ignored when detecting the host.
 *   - malformed URLs fail closed (returns false, never throws).
 *
 * Accepted loopback addresses: 127.0.0.1, localhost, ::1 (IPv6 loopback).
 * 0.0.0.0 is explicitly rejected — it binds all interfaces and is not a safe
 * loopback target.
 *
 * Exported so that vitest.global.ts uses the same authoritative check and the
 * two files cannot implement conflicting local-host detection logic.
 */
export function isLocalEmbeddedDb(url: string): boolean {
  try {
    // V-01: Only accept postgres:// and postgresql:// schemes.
    // Without this check, an http:// or https:// URL whose host is 127.0.0.1:5433
    // would pass: the regex replace is a no-op for non-postgres schemes, so
    // new URL(url) parses the original URL and the host+port check succeeds.
    const schemeRegex = /^postgres(?:ql)?:\/\//i;
    if (!schemeRegex.test(url)) return false;
    // Normalise the postgres(ql):// scheme to http:// so the WHATWG URL parser
    // can extract hostname and port without protocol-specific special-casing.
    const normalized = url.replace(schemeRegex, "http://");
    const parsed = new URL(normalized);
    // V-02: Node.js v22+ (WHATWG-aligned) returns "[::1]" from parsed.hostname
    // for IPv6 addresses — brackets are retained, not stripped.  Earlier versions
    // returned "::1" without brackets.  Accept both forms so the check works
    // across Node.js versions.
    const host = parsed.hostname.toLowerCase();
    // parsed.port is always the explicit port string, never the protocol default.
    // An absent port returns "" — treat that as "5432" (PostgreSQL default) which
    // is not 5433, so it correctly returns false.
    const port = parsed.port;
    const isLoopback =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]";
    return isLoopback && port === "5433";
  } catch {
    // Malformed or unparseable URL — fail closed, never treat as local.
    return false;
  }
}

export type TestDatabaseMode = "local" | "staging";

export const LOCAL_TEST_DATABASE_URL =
  "postgresql://postgres:postgres@127.0.0.1:5433/drcollab_test?schema=public";

export interface TestDatabaseValidationResult {
  ok: boolean;
  mode?: TestDatabaseMode;
  error?: string;
}

export const STAGING_ALLOWLIST = {
  projectRef: "mgabrcunayvbrbekuaxg",
  poolerHost: "aws-1-ap-southeast-2.pooler.supabase.com",
  database: "postgres",
  schema: "test_runner",
  ports: {
    transaction: "6543",
    session: "5432",
  },
} as const;

// Approved query parameters for staging connection URLs
const APPROVED_STAGING_TRANSACTION_PARAMS = new Set([
  "schema",
  "pgbouncer",
  "connection_limit",
  "connect_timeout",
  "pool_timeout",
  "sslmode",
]);

const APPROVED_STAGING_SESSION_PARAMS = new Set([
  "schema",
  "sslmode",
  "connect_timeout",
  "pool_timeout",
]);

interface ParsedUrlComponents {
  host: string;
  port: string;
  username: string;
  hasPassword: boolean;
  pathname: string;
  searchParams: URLSearchParams;
}

function parseAndVerifyPostgresUrl(rawUrl: string, label: string): { ok: boolean; components?: ParsedUrlComponents; error?: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: `${label} is empty or not a string` };
  }

  const schemeRegex = /^postgres(?:ql)?:\/\//i;
  if (!schemeRegex.test(rawUrl)) {
    return { ok: false, error: `${label} does not use postgres:// or postgresql:// scheme` };
  }

  try {
    const normalized = rawUrl.replace(schemeRegex, "http://");
    const parsed = new URL(normalized);

    const host = parsed.hostname.toLowerCase();
    const port = parsed.port;
    const username = decodeURIComponent(parsed.username || "");
    const hasPassword = Boolean(parsed.password && parsed.password.length > 0);
    const pathname = parsed.pathname.replace(/^\//, "");

    return {
      ok: true,
      components: {
        host,
        port,
        username,
        hasPassword,
        pathname,
        searchParams: parsed.searchParams,
      },
    };
  } catch {
    return { ok: false, error: `${label} has invalid format or URL encoding` };
  }
}

function validateStagingUrlParameters(
  searchParams: URLSearchParams,
  allowedParams: Set<string>,
  requirePgbouncer: boolean,
  label: string
): { ok: boolean; error?: string } {
  // Reject duplicate schema parameters
  const schemaParams = searchParams.getAll("schema");
  if (schemaParams.length === 0) {
    return { ok: false, error: `${label} is missing required ?schema= parameter` };
  }
  if (schemaParams.length > 1) {
    return { ok: false, error: `${label} contains duplicate schema parameters` };
  }
  if (schemaParams[0] !== STAGING_ALLOWLIST.schema) {
    return {
      ok: false,
      error: `${label} schema '${schemaParams[0]}' is rejected; must strictly be '${STAGING_ALLOWLIST.schema}'`,
    };
  }

  // Reject duplicate parameters for any key
  for (const key of searchParams.keys()) {
    if (searchParams.getAll(key).length > 1) {
      return { ok: false, error: `${label} contains duplicate parameter '${key}'` };
    }
  }

  // Reject unexpected parameters
  for (const key of searchParams.keys()) {
    if (!allowedParams.has(key)) {
      return {
        ok: false,
        error: `${label} contains unapproved parameter '${key}'`,
      };
    }
  }

  // Validate pgbouncer parameter
  if (requirePgbouncer) {
    const pgbouncer = searchParams.get("pgbouncer");
    if (!pgbouncer) {
      return { ok: false, error: `${label} requires ?pgbouncer=true for transaction pooling` };
    }
    if (pgbouncer !== "true") {
      return { ok: false, error: `${label} has invalid pgbouncer value '${pgbouncer}'; must be 'true'` };
    }
  } else {
    if (searchParams.has("pgbouncer")) {
      return { ok: false, error: `${label} (session pooler) must not include pgbouncer parameter` };
    }
  }

  // Validate optional positive integer timeout parameters
  for (const timeoutParam of ["connect_timeout", "pool_timeout"] as const) {
    if (searchParams.has(timeoutParam)) {
      const value = searchParams.get(timeoutParam) ?? "";
      if (!/^[1-9]\d*$/.test(value)) {
        return {
          ok: false,
          error: `${label} has invalid ${timeoutParam} value '${value}'; must be a positive integer`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Authoritative fail-closed validator for test database configurations.
 * 
 * Enforces:
 * 1. NODE_ENV must be strictly "test" when process.env.NODE_ENV is checked.
 * 2. BOTH testUrl (TEST_DATABASE_URL) and directUrl (DIRECT_DATABASE_URL) are checked.
 * 3. Local mode requires testUrl to be local embedded Postgres (port 5433).
 *    If directUrl is provided, it must also be local embedded Postgres (port 5433).
 * 4. Staging mode requires BOTH testUrl and directUrl to be explicitly provided.
 *    - testUrl must be staging transaction pooler (port 6543, pgbouncer=true, schema=test_runner).
 *    - directUrl must be staging session pooler (port 5432, schema=test_runner, no pgbouncer).
 * 5. Production project (chooseyourcreator) is strictly rejected across both URLs.
 * 6. Credentials (username/password) are mandatory and validated; values are NEVER exposed in errors.
 */
export function validateTestDatabaseTarget(
  testUrl: string,
  options?: { directUrl?: string; expectedMode?: TestDatabaseMode }
): TestDatabaseValidationResult {
  try {
    // 1. Validate actual NODE_ENV
    const currentEnv = process.env.NODE_ENV;
    if (currentEnv !== "test") {
      return {
        ok: false,
        error: `Database testing requires NODE_ENV=test (actual process.env.NODE_ENV is: '${currentEnv ?? "undefined"}')`,
      };
    }

    // 2. Reject production project keyword anywhere in either input string
    if (typeof testUrl === "string" && testUrl.toLowerCase().includes("chooseyourcreator")) {
      return { ok: false, error: "TEST_DATABASE_URL targets production project chooseyourcreator" };
    }
    if (typeof options?.directUrl === "string" && options.directUrl.toLowerCase().includes("chooseyourcreator")) {
      return { ok: false, error: "DIRECT_DATABASE_URL targets production project chooseyourcreator" };
    }

    // 3. Parse TEST_DATABASE_URL
    const parsedTest = parseAndVerifyPostgresUrl(testUrl, "TEST_DATABASE_URL");
    if (!parsedTest.ok || !parsedTest.components) {
      return { ok: false, error: parsedTest.error };
    }

    const testComp = parsedTest.components;

    // Check credential completeness on testUrl
    if (!testComp.username) {
      return { ok: false, error: "TEST_DATABASE_URL is missing username" };
    }
    if (!testComp.hasPassword) {
      return { ok: false, error: "TEST_DATABASE_URL is missing password" };
    }
    if (!testComp.pathname) {
      return { ok: false, error: "TEST_DATABASE_URL is missing database name" };
    }

    // 4. Determine Mode based on testUrl
    const testIsLocal = isLocalEmbeddedDb(testUrl);

    if (options?.expectedMode === "local" && !testIsLocal) {
      return {
        ok: false,
        error:
          "Local test mode requires a local embedded PostgreSQL URL (127.0.0.1:5433 / localhost:5433 / [::1]:5433); remote URLs are rejected",
      };
    }

    if (options?.expectedMode === "staging" && testIsLocal) {
      return {
        ok: false,
        error: "Staging test mode requires the dedicated staging Supabase URL; local URLs are rejected",
      };
    }

    if (testIsLocal) {
      if (testUrl.toLowerCase().includes("supabase")) {
        return {
          ok: false,
          error: "Local test mode rejects URLs referencing supabase",
        };
      }
      if (testComp.pathname !== "drcollab_test") {
        return {
          ok: false,
          error: `Local test database '${testComp.pathname}' is rejected; must strictly be 'drcollab_test'`,
        };
      }
      const localSchema = testComp.searchParams.get("schema");
      if (localSchema && localSchema !== "public") {
        return {
          ok: false,
          error: `Local test database schema '${localSchema}' is rejected; must be 'public'`,
        };
      }

      // In local mode, if DIRECT_DATABASE_URL is provided, it must also be local
      if (options?.directUrl) {
        const directIsLocal = isLocalEmbeddedDb(options.directUrl);
        if (!directIsLocal) {
          return {
            ok: false,
            error: "DIRECT_DATABASE_URL is not an approved local embedded database URL",
          };
        }
        const parsedDirect = parseAndVerifyPostgresUrl(options.directUrl, "DIRECT_DATABASE_URL");
        if (!parsedDirect.ok || !parsedDirect.components) {
          return { ok: false, error: parsedDirect.error };
        }
        if (!parsedDirect.components.username || !parsedDirect.components.hasPassword) {
          return { ok: false, error: "DIRECT_DATABASE_URL is missing username or password" };
        }
        if (parsedDirect.components.pathname !== "drcollab_test") {
          return {
            ok: false,
            error: `Local DIRECT_DATABASE_URL database '${parsedDirect.components.pathname}' is rejected; must strictly be 'drcollab_test'`,
          };
        }
      }
      return { ok: true, mode: "local" };
    }

    // 5. Staging Mode
    // Staging requires BOTH TEST_DATABASE_URL and DIRECT_DATABASE_URL to be explicitly configured
    if (!options?.directUrl) {
      return {
        ok: false,
        error: "Staging database testing requires an explicit DIRECT_DATABASE_URL (session pooler)",
      };
    }

    // Parse and verify DIRECT_DATABASE_URL
    const parsedDirect = parseAndVerifyPostgresUrl(options.directUrl, "DIRECT_DATABASE_URL");
    if (!parsedDirect.ok || !parsedDirect.components) {
      return { ok: false, error: parsedDirect.error };
    }

    const directComp = parsedDirect.components;

    if (!directComp.username) {
      return { ok: false, error: "DIRECT_DATABASE_URL is missing username" };
    }
    if (!directComp.hasPassword) {
      return { ok: false, error: "DIRECT_DATABASE_URL is missing password" };
    }
    if (!directComp.pathname) {
      return { ok: false, error: "DIRECT_DATABASE_URL is missing database name" };
    }

    // Validate TEST_DATABASE_URL against Staging Transaction Pooler criteria
    if (testComp.host !== STAGING_ALLOWLIST.poolerHost) {
      return {
        ok: false,
        error: `TEST_DATABASE_URL host '${testComp.host}' does not match staging pooler host '${STAGING_ALLOWLIST.poolerHost}'`,
      };
    }
    if (testComp.port !== STAGING_ALLOWLIST.ports.transaction) {
      return {
        ok: false,
        error: `TEST_DATABASE_URL port '${testComp.port}' is invalid; transaction pooler must use port ${STAGING_ALLOWLIST.ports.transaction}`,
      };
    }
    if (testComp.username !== `postgres.${STAGING_ALLOWLIST.projectRef}`) {
      return {
        ok: false,
        error: `TEST_DATABASE_URL username does not identify staging project ref '${STAGING_ALLOWLIST.projectRef}'`,
      };
    }
    if (testComp.pathname !== STAGING_ALLOWLIST.database) {
      return {
        ok: false,
        error: `TEST_DATABASE_URL database '${testComp.pathname}' must be '${STAGING_ALLOWLIST.database}'`,
      };
    }

    const testParamCheck = validateStagingUrlParameters(
      testComp.searchParams,
      APPROVED_STAGING_TRANSACTION_PARAMS,
      true, // require pgbouncer=true
      "TEST_DATABASE_URL"
    );
    if (!testParamCheck.ok) {
      return { ok: false, error: testParamCheck.error };
    }

    // Validate DIRECT_DATABASE_URL against Staging Session Pooler criteria
    if (directComp.host !== STAGING_ALLOWLIST.poolerHost) {
      return {
        ok: false,
        error: `DIRECT_DATABASE_URL host '${directComp.host}' does not match staging session host '${STAGING_ALLOWLIST.poolerHost}'`,
      };
    }
    if (directComp.port !== STAGING_ALLOWLIST.ports.session) {
      return {
        ok: false,
        error: `DIRECT_DATABASE_URL port '${directComp.port}' is invalid; session pooler must use port ${STAGING_ALLOWLIST.ports.session}`,
      };
    }
    if (directComp.username !== `postgres.${STAGING_ALLOWLIST.projectRef}`) {
      return {
        ok: false,
        error: `DIRECT_DATABASE_URL username does not identify staging project ref '${STAGING_ALLOWLIST.projectRef}'`,
      };
    }
    if (directComp.pathname !== STAGING_ALLOWLIST.database) {
      return {
        ok: false,
        error: `DIRECT_DATABASE_URL database '${directComp.pathname}' must be '${STAGING_ALLOWLIST.database}'`,
      };
    }

    const directParamCheck = validateStagingUrlParameters(
      directComp.searchParams,
      APPROVED_STAGING_SESSION_PARAMS,
      false, // session pooler must NOT have pgbouncer
      "DIRECT_DATABASE_URL"
    );
    if (!directParamCheck.ok) {
      return { ok: false, error: directParamCheck.error };
    }

    return { ok: true, mode: "staging" };
  } catch {
    return { ok: false, error: "Failed to parse database URLs; malformed format" };
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" }, () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

function describeDatabaseUrl(databaseUrl: string): string {
  try {
    const normalized = databaseUrl.replace(/^postgres:\/\//, "postgresql://");
    const u = new URL(normalized.replace(/^postgresql:\/\//, "http://"));
    const port = u.port || "5432";
    return `${u.hostname}:${port}`;
  } catch {
    return "(invalid DATABASE_URL)";
  }
}

function validateProductionDatabaseUrl(databaseUrl: string, envName: string): void {
  if (process.env.NODE_ENV !== "production") return;
  const portMatch = databaseUrl.match(/:(\d{4,5})\//);
  const port = portMatch?.[1] ?? "";

  if (envName === "DATABASE_URL") {
    if (port === "6543" && !databaseUrl.includes("pgbouncer=true")) {
      console.warn(
        `[db-config] ${envName} uses Supabase transaction pooler port 6543 but is missing ?pgbouncer=true. ` +
          "Add ?pgbouncer=true to disable prepared statements.",
      );
    }
    if (port === "5432" && !databaseUrl.includes("pgbouncer=true")) {
      console.warn(
        `[db-config] ${envName} is connecting to port 5432 in session mode. Under load or rolling deployments, ` +
          "this can trigger EMAXCONNSESSION (max clients reached in session mode: 15). " +
          "Switching to port 6543 with ?pgbouncer=true&connection_limit=5&pool_timeout=15 is recommended.",
      );
    }
  }

  if (envName === "DIRECT_DATABASE_URL" && port === "6543") {
    console.warn(
      `[db-config] ${envName} is set to port 6543 (transaction pooler). ` +
        "Prisma migrations require a session pooler (port 5432) or direct connection (db.*.supabase.co:5432).",
    );
  }
}

function createProbeDatabaseUrl(rawUrl: string): string {
  try {
    const isPostgresProtocol = /^postgres(?:ql)?:\/\//i.test(rawUrl);
    if (!isPostgresProtocol) return rawUrl;
    const protocolMatch = rawUrl.match(/^postgres(?:ql)?:\/\//i);
    const originalProtocol = protocolMatch ? protocolMatch[0] : "postgresql://";
    const parsed = new URL(rawUrl.replace(/^postgres(?:ql)?:\/\//i, "http://"));
    parsed.searchParams.set("connection_limit", "1");
    if (!parsed.searchParams.has("pool_timeout")) {
      parsed.searchParams.set("pool_timeout", "5");
    }
    return parsed.toString().replace(/^http:\/\//i, originalProtocol);
  } catch {
    return rawUrl;
  }
}

export async function canReachDatabase(databaseUrl: string): Promise<{ ok: boolean; error?: string }> {
  const probeMs = process.env.NODE_ENV === "production" ? 20_000 : 4_000;
  const runtimeUrl = process.env.DATABASE_URL ?? config.databaseUrl;

  // If probing the primary runtime database (outside test mode where globalSetup may switch DATABASE_URL),
  // reuse the shared singleton to avoid creating an extra connection pool.
  if (databaseUrl === runtimeUrl && process.env.NODE_ENV !== "test") {
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        delay(probeMs).then(() => {
          throw new Error("database probe timeout");
        }),
      ]);
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  }

  // For different URLs (e.g. DIRECT_DATABASE_URL), use a temporary single-connection client (guaranteed connection_limit=1)
  const targetUrl = createProbeDatabaseUrl(databaseUrl);
  const client = new PrismaClient({ datasources: { db: { url: targetUrl } } });
  try {
    await Promise.race([
      client.$queryRaw`SELECT 1`,
      delay(probeMs).then(() => {
        throw new Error("database probe timeout");
      }),
    ]);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/** Dev-only: free a stuck listener on the embedded Postgres port (Windows). */
function releaseLocalPort(port: number) {
  if (process.platform !== "win32") return;
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess"`,
      { encoding: "utf8" },
    ).trim();
    const pid = Number(out);
    if (Number.isFinite(pid) && pid > 0) {
      execSync(`taskkill /F /PID ${pid}`, { stdio: "pipe" });
      console.warn(`Stopped process ${pid} on port ${port} (database was not responding).`);
    }
  } catch {
    // Port may already be free.
  }
}

function waitForPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const socket = net.connect({ port, host: "127.0.0.1" }, () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => {
        if (Date.now() - started > 30000) resolve(false);
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

/** Stop embedded Postgres workers still bound to our data directory (Windows). */
function killPostgresForDataDir(dir: string) {
  if (process.platform !== "win32") return;
  const fragment = dir.replace(/'/g, "''");
  try {
    execSync(
      `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = 'postgres.exe'\\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*${fragment}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { stdio: "pipe" },
    );
  } catch {
    // No matching processes.
  }
}

function clearStalePgLock() {
  killPostgresForDataDir(dataDir);
  const lock = path.join(dataDir, "postmaster.pid");
  if (!fs.existsSync(lock)) return;
  const pid = Number(fs.readFileSync(lock, "utf8").split(/\s+/)[0]);
  let running = false;
  if (Number.isFinite(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      running = true;
    } catch {
      running = false;
    }
  }
  if (!running) {
    fs.unlinkSync(lock);
    console.warn("Removed stale PostgreSQL lock (postmaster.pid).");
    return;
  }
  throw new Error(
    `Refusing to start PostgreSQL: postmaster.pid references active PID ${pid} that does not match ${dataDir}.`,
  );
}

function resolveEmbeddedPostgresBinary(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkgMap: Record<string, string> = {
      "win32:x64": "@embedded-postgres/windows-x64",
      "linux:x64": "@embedded-postgres/linux-x64",
      "linux:arm64": "@embedded-postgres/linux-arm64",
      "darwin:x64": "@embedded-postgres/darwin-x64",
      "darwin:arm64": "@embedded-postgres/darwin-arm64",
    };
    const pkg = pkgMap[`${process.platform}:${process.arch}`];
    if (!pkg) return null;
    const mod = require(pkg) as { postgres?: string };
    return typeof mod?.postgres === "string" ? mod.postgres : null;
  } catch {
    return null;
  }
}

async function ensureLocalDatabaseExists(pg: EmbeddedPostgres, dbName: string): Promise<void> {
  const client = pg.getPgClient("postgres", "127.0.0.1");
  try {
    await client.connect();
    await client.query(`CREATE DATABASE ${client.escapeIdentifier(dbName)}`);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "42P04") {
      throw new Error(
        `Failed to ensure local database '${dbName}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function verifyRunningPostgresDataDir(databaseUrl: string): Promise<void> {
  const targetUrl = createProbeDatabaseUrl(databaseUrl);
  const client = new PrismaClient({ datasources: { db: { url: targetUrl } } });
  try {
    const rows = await client.$queryRaw<Array<{ data_directory: string }>>`SHOW data_directory`;
    const actualRaw = rows[0]?.data_directory;
    if (!actualRaw) {
      throw new Error("Running PostgreSQL did not return SHOW data_directory");
    }
    const expected = path.resolve(dataDir);
    const actual = path.resolve(actualRaw);
    const matches =
      process.platform === "win32"
        ? expected.toLowerCase() === actual.toLowerCase()
        : expected === actual;
    if (!matches) {
      throw new Error(
        `PostgreSQL on 127.0.0.1:${config.pgPort} uses unexpected data directory '${actual}' (expected '${expected}'). Refusing to reuse unrelated PostgreSQL instance.`,
      );
    }
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * Launch postgres.exe outside the Windows Job Object so it survives Node.js exit.
 *
 * WHY THIS IS NEEDED ON WINDOWS:
 *   Node.js's spawn() with detached:true does NOT remove the child from the
 *   parent's Windows Job Object (the console job created by the shell or by
 *   Node itself).  When the parent process exits, Windows automatically
 *   terminates every process in the same job — including the "detached" child.
 *   child.unref() only stops Node's event loop from waiting; it does not remove
 *   the child from the job.
 *
 * FIX:
 *   PowerShell's Start-Process creates a brand-new process tree that is NOT
 *   part of the calling process's job object.  The process therefore survives
 *   after the Node.js process (and Vitest) exit.
 *
 * ON POSIX (Linux / macOS):
 *   Job objects do not exist.  detached+unref works correctly, so we keep the
 *   simpler spawn() path there.
 */
function launchPostgresDetached(postgresBin: string, port: number): void {
  if (process.platform === "win32") {
    // Escape single-quotes in paths for PowerShell string literals.
    const binEscaped = postgresBin.replace(/'/g, "''");
    const dirEscaped = dataDir.replace(/'/g, "''");
    // -WindowStyle Hidden — no console window appears.
    // -PassThru | Out-Null — wait for the process object to be created but
    //   discard it immediately; ensures Start-Process fully launched before
    //   the PowerShell command returns.
    execSync(
      `powershell -NoProfile -WindowStyle Hidden -Command ` +
        `"Start-Process -FilePath '${binEscaped}' ` +
        `-ArgumentList '-D','${dirEscaped}','-p','${port}' ` +
        `-WindowStyle Hidden -PassThru | Out-Null"`,
      { stdio: "pipe" },
    );
  } else {
    // POSIX: detached + unref is sufficient (no job-object inheritance).
    const child = spawn(postgresBin, ["-D", dataDir, "-p", String(port)], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, LC_MESSAGES: "en_US.UTF-8" },
    });
    child.unref();
  }
}

async function startEmbeddedPostgres(): Promise<void> {
  fs.mkdirSync(dataDir, { recursive: true });
  clearStalePgLock();
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: config.pgUser,
    password: config.pgPassword,
    port: config.pgPort,
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
  });
  const marker = path.join(dataDir, "PG_VERSION");
  if (!fs.existsSync(marker)) {
    await pg.initialise();
  }

  const postgresBin = resolveEmbeddedPostgresBinary();
  if (!postgresBin) {
    throw new Error(
      `Unsupported platform/architecture '${process.platform}:${process.arch}' for detached embedded PostgreSQL startup. ` +
        "Install the matching @embedded-postgres binary package or start PostgreSQL manually on 127.0.0.1:5433.",
    );
  }

  let startError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      // Launch postgres outside the Windows Job Object (or detached+unref on POSIX).
      launchPostgresDetached(postgresBin, config.pgPort);

      const portReady = await waitForPort(config.pgPort);
      if (!portReady) {
        throw new Error(`PostgreSQL did not listen on port ${config.pgPort}`);
      }

      const probeUrl = `postgresql://${config.pgUser}:${config.pgPassword}@127.0.0.1:${config.pgPort}/postgres`;
      let dbReady = false;
      for (let probeAttempt = 0; probeAttempt < 20; probeAttempt += 1) {
        if ((await canReachDatabase(probeUrl)).ok) {
          dbReady = true;
          break;
        }
        await delay(250);
      }
      if (!dbReady) {
        throw new Error(`PostgreSQL on port ${config.pgPort} did not become ready for connections`);
      }

      startError = undefined;
      break;
    } catch (error) {
      startError = error;
      killPostgresForDataDir(dataDir);
      clearStalePgLock();
      await delay(1000);
    }
  }
  if (startError) throw startError;
  await ensureLocalDatabaseExists(pg, config.pgDatabase);
  await ensureLocalDatabaseExists(pg, "drcollab_test");
}

export async function ensurePostgres(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL ?? config.databaseUrl;
  if (!isLocalEmbeddedDb(databaseUrl)) {
    return;
  }

  if ((await canReachDatabase(databaseUrl)).ok) {
    await verifyRunningPostgresDataDir(databaseUrl);
    return;
  }

  if (await portOpen(config.pgPort)) {
    console.warn(
      `Port ${config.pgPort} is in use but PostgreSQL is not accepting connections. Checking if it belongs to ${dataDir}...`,
    );
    killPostgresForDataDir(dataDir);
    await delay(800);
    if (await portOpen(config.pgPort)) {
      throw new Error(
        `Port ${config.pgPort} is occupied by another process not using ${dataDir}. Refusing to terminate unrelated processes.`,
      );
    }
    clearStalePgLock();
  }

  if (!starting) {
    starting = (async () => {
      await startEmbeddedPostgres();
    })().finally(() => {
      starting = null;
    });
  }
  await starting;

  const ready = await waitForPort(config.pgPort);
  if (!ready) {
    throw new Error(`PostgreSQL did not start on port ${config.pgPort}. Check ${dataDir}`);
  }

  const localProbe = await canReachDatabase(databaseUrl);
  if (!localProbe.ok) {
    throw new Error(
      `PostgreSQL is running on port ${config.pgPort} but the app cannot connect. ` +
        `Verify DATABASE_URL in backend/.env matches user postgres / database drcollab.`,
    );
  }
}

/** Apply pending SQL migrations in production (Supabase session pooler via DIRECT_DATABASE_URL). */
export function applyProductionMigrations(): void {
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.SKIP_PRISMA_MIGRATE === "1") return;

  console.log("Applying database migrations (prisma migrate deploy)…");
  try {
    const schemaPath = path.join(apiRoot, "prisma", "schema.prisma");
    execSync(`npx prisma migrate deploy --schema "${schemaPath}"`, {
      cwd: apiRoot,
      stdio: "inherit",
      env: process.env,
      timeout: 180_000,
    });
  } catch (error) {
    const hint =
      "Ensure DIRECT_DATABASE_URL is the Supabase Session pooler (port 5432 on *.pooler.supabase.com), " +
      "not db.*.supabase.co. DATABASE_URL should be the Transaction pooler (port 6543) with ?pgbouncer=true.";
    throw new Error(
      `prisma migrate deploy failed. ${hint} ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Fail fast at startup if the database is unreachable (no schema changes). */
export async function verifyDatabaseConnection(databaseUrl = process.env.DATABASE_URL ?? config.databaseUrl): Promise<void> {
  validateProductionDatabaseUrl(databaseUrl, "DATABASE_URL");
  const directUrl = process.env.DIRECT_DATABASE_URL?.trim();
  if (directUrl) {
    validateProductionDatabaseUrl(directUrl, "DIRECT_DATABASE_URL");
  }

  // 1. Verify runtime database connectivity
  const runtimeProbe = await canReachDatabase(databaseUrl);
  if (!runtimeProbe.ok) {
    const target = describeDatabaseUrl(databaseUrl);
    let message = `Cannot connect to PostgreSQL via DATABASE_URL (${target}): ${runtimeProbe.error ?? "unknown error"}.`;
    if (directUrl && directUrl !== databaseUrl) {
      const directProbe = await canReachDatabase(directUrl);
      if (directProbe.ok) {
        message +=
          " Note: DIRECT_DATABASE_URL succeeded, but runtime DATABASE_URL failed. " +
          "Verify that DATABASE_URL uses the Supabase Transaction pooler (port 6543) with ?pgbouncer=true.";
      }
    }
    throw new Error(message);
  }

  // 2. In production, verify migration database connectivity if distinct
  if (process.env.NODE_ENV === "production" && directUrl && directUrl !== databaseUrl) {
    const migrationProbe = await canReachDatabase(directUrl);
    if (!migrationProbe.ok) {
      const target = describeDatabaseUrl(directUrl);
      throw new Error(
        `Cannot connect to PostgreSQL via DIRECT_DATABASE_URL (${target}): ${migrationProbe.error ?? "unknown error"}. ` +
          "Prisma migrations will not be able to execute.",
      );
    }
  }
}

/**
 * Dev/test only — never run from production server startup.
 * Permitted only when databaseUrl targets local embedded Postgres
 * (127.0.0.1:5433 / localhost:5433 / [::1]:5433) as determined by the
 * authoritative URL-parsed isLocalEmbeddedDb() check.
 *
 * R-11: ALLOW_DB_PUSH=true no longer overrides the remote-host safety check.
 * The previous escape hatch allowed arbitrary remote databases to receive a
 * schema push when the env-var was set.  That bypass is removed.  The only
 * permitted target is the local embedded PostgreSQL instance; any other URL
 * causes an unconditional hard failure regardless of environment variables.
 */
export async function pushSchema(databaseUrl = config.databaseUrl, acceptDataLoss = false): Promise<void> {
  // R-11: Use the authoritative URL-parsed local check — no env-var bypass.
  if (!isLocalEmbeddedDb(databaseUrl)) {
    throw new Error(
      "Refusing prisma db push: target is not the local embedded PostgreSQL " +
      "instance (127.0.0.1:5433 / localhost:5433 / [::1]:5433). " +
      "Use prisma migrate deploy for non-local databases. " +
      "ALLOW_DB_PUSH=true is no longer honoured to prevent accidental " +
      "remote or production schema pushes.",
    );
  }

  const args = ["prisma", "db", "push", "--skip-generate"];
  if (acceptDataLoss) args.push("--accept-data-loss");

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      execSync(`npx ${args.join(" ")}`, {
        cwd: apiRoot,
        stdio: "pipe",
        env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: databaseUrl },
        timeout: 120_000,
      });
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await delay(1500 * attempt);
    }
  }
  throw new Error(
    `prisma db push failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}
