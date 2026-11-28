import { describe, expect, it } from "vitest";
import { validateTestDatabaseTarget } from "./ensure-db.js";

describe("validateTestDatabaseTarget Security Corrections", () => {
  const validLocalUrls = [
    "postgresql://postgres:postgres@127.0.0.1:5433/drcollab_test",
    "postgresql://postgres:postgres@localhost:5433/drcollab_test",
    "postgresql://postgres:postgres@[::1]:5433/drcollab_test",
    "postgres://postgres:postgres@127.0.0.1:5433/drcollab_test",
  ];

  const validStagingPooler =
    "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&pgbouncer=true";
  const validStagingSession =
    "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres?schema=test_runner";

  it("approves all supported local embedded URLs when DIRECT_DATABASE_URL is omitted", () => {
    process.env.NODE_ENV = "test";
    for (const url of validLocalUrls) {
      const res = validateTestDatabaseTarget(url);
      expect(res.ok).toBe(true);
      expect(res.mode).toBe("local");
    }
  });

  it("approves local TEST_DATABASE_URL paired with local DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const res = validateTestDatabaseTarget(validLocalUrls[0], {
      directUrl: validLocalUrls[1],
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("local");
  });

  it("rejects local TEST_DATABASE_URL paired with production DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const prodDirect =
      "postgresql://postgres.chooseyourcreator:secret@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?schema=test_runner";
    const res = validateTestDatabaseTarget(validLocalUrls[0], {
      directUrl: prodDirect,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/production project chooseyourcreator/i);
  });

  it("rejects local TEST_DATABASE_URL paired with remote unapproved DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const remoteDirect =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:secret@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres?schema=test_runner";
    const res = validateTestDatabaseTarget(validLocalUrls[0], {
      directUrl: remoteDirect,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/DIRECT_DATABASE_URL is not an approved local embedded database URL/i);
  });

  it("approves correct staging transaction pooler paired with session pooler when NODE_ENV=test", () => {
    process.env.NODE_ENV = "test";
    const res = validateTestDatabaseTarget(validStagingPooler, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("staging");
  });

  it("rejects staging TEST_DATABASE_URL without explicit DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const res = validateTestDatabaseTarget(validStagingPooler);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Staging database testing requires an explicit DIRECT_DATABASE_URL/i);
  });

  it("rejects staging TEST_DATABASE_URL paired with production DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const prodDirect =
      "postgresql://postgres.chooseyourcreator:secret@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres?schema=test_runner";
    const res = validateTestDatabaseTarget(validStagingPooler, {
      directUrl: prodDirect,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/production project chooseyourcreator/i);
  });

  it("rejects staging TEST_DATABASE_URL with transaction pooler port as DIRECT_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const wrongDirect = validStagingPooler; // Port 6543
    const res = validateTestDatabaseTarget(validStagingPooler, {
      directUrl: wrongDirect,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/DIRECT_DATABASE_URL port '6543' is invalid; session pooler must use port 5432/i);
  });

  it("rejects session pooler port for TEST_DATABASE_URL", () => {
    process.env.NODE_ENV = "test";
    const wrongTest = validStagingSession; // Port 5432
    const res = validateTestDatabaseTarget(wrongTest, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL port '5432' is invalid; transaction pooler must use port 6543/i);
  });

  it("rejects when actual process.env.NODE_ENV is not 'test'", () => {
    process.env.NODE_ENV = "development";
    try {
      const res = validateTestDatabaseTarget(validStagingPooler, {
        directUrl: validStagingSession,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/requires NODE_ENV=test \(actual process\.env\.NODE_ENV is: 'development'\)/i);
    } finally {
      process.env.NODE_ENV = "test";
    }
  });

  it("rejects URLs with missing password", () => {
    process.env.NODE_ENV = "test";
    const noPasswordPooler =
      "postgresql://postgres.mgabrcunayvbrbekuaxg@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&pgbouncer=true";
    const res = validateTestDatabaseTarget(noPasswordPooler, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL is missing password/i);
  });

  it("rejects URLs with missing username", () => {
    process.env.NODE_ENV = "test";
    const noUser =
      "postgresql://:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&pgbouncer=true";
    const res = validateTestDatabaseTarget(noUser, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL is missing username/i);
  });

  it("rejects duplicate schema parameters", () => {
    process.env.NODE_ENV = "test";
    const dupSchema =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&schema=public&pgbouncer=true";
    const res = validateTestDatabaseTarget(dupSchema, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL contains duplicate schema parameters/i);
  });

  it("rejects unexpected query parameters on staging connection", () => {
    process.env.NODE_ENV = "test";
    const unexpectedParam =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&pgbouncer=true&search_path=public";
    const res = validateTestDatabaseTarget(unexpectedParam, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL contains unapproved parameter 'search_path'/i);
  });

  it("rejects missing pgbouncer parameter on transaction pooler URL", () => {
    process.env.NODE_ENV = "test";
    const noPgbouncer =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner";
    const res = validateTestDatabaseTarget(noPgbouncer, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL requires \?pgbouncer=true for transaction pooling/i);
  });

  it("rejects incorrect pgbouncer setting on transaction pooler URL", () => {
    process.env.NODE_ENV = "test";
    const falsePgbouncer =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres?schema=test_runner&pgbouncer=false";
    const res = validateTestDatabaseTarget(falsePgbouncer, {
      directUrl: validStagingSession,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TEST_DATABASE_URL has invalid pgbouncer value 'false'; must be 'true'/i);
  });

  it("rejects pgbouncer parameter on DIRECT_DATABASE_URL (session pooler)", () => {
    process.env.NODE_ENV = "test";
    const sessionWithPgbouncer =
      "postgresql://postgres.mgabrcunayvbrbekuaxg:dummySecret123@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres?schema=test_runner&pgbouncer=true";
    const res = validateTestDatabaseTarget(validStagingPooler, {
      directUrl: sessionWithPgbouncer,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/DIRECT_DATABASE_URL contains unapproved parameter 'pgbouncer'/i);
  });

  it("approves staging URLs with valid positive integer connect_timeout and pool_timeout", () => {
    process.env.NODE_ENV = "test";
    const poolerWithTimeouts = `${validStagingPooler}&connection_limit=5&connect_timeout=10&pool_timeout=10`;
    const sessionWithTimeouts = `${validStagingSession}&connect_timeout=10&pool_timeout=10`;
    const res = validateTestDatabaseTarget(poolerWithTimeouts, {
      directUrl: sessionWithTimeouts,
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("staging");
  });

  it("rejects non-positive or non-integer connect_timeout and pool_timeout on staging URLs", () => {
    process.env.NODE_ENV = "test";
    const invalidCases = [
      { param: "connect_timeout", value: "0" },
      { param: "connect_timeout", value: "-5" },
      { param: "connect_timeout", value: "abc" },
      { param: "connect_timeout", value: "1.5" },
      { param: "connect_timeout", value: "" },
      { param: "pool_timeout", value: "0" },
      { param: "pool_timeout", value: "-10" },
      { param: "pool_timeout", value: "ten" },
      { param: "pool_timeout", value: "" },
    ];

    for (const { param, value } of invalidCases) {
      const url = `${validStagingPooler}&${param}=${value}`;
      const res = validateTestDatabaseTarget(url, {
        directUrl: validStagingSession,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(new RegExp(`TEST_DATABASE_URL has invalid ${param} value.*must be a positive integer`, "i"));
    }
  });

  it("enforces expectedMode='local' and rejects remote/staging URLs without fallback", () => {
    process.env.NODE_ENV = "test";
    const localWithSchema = "postgresql://postgres:postgres@127.0.0.1:5433/drcollab_test?schema=public";
    const okRes = validateTestDatabaseTarget(localWithSchema, {
      directUrl: localWithSchema,
      expectedMode: "local",
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.mode).toBe("local");

    const remoteRes = validateTestDatabaseTarget(validStagingPooler, {
      directUrl: validStagingSession,
      expectedMode: "local",
    });
    expect(remoteRes.ok).toBe(false);
    expect(remoteRes.error).toMatch(/Local test mode requires a local embedded PostgreSQL URL/i);
  });

  it("rejects non-test local database name or non-public local schema", () => {
    process.env.NODE_ENV = "test";
    const devDbUrl = "postgresql://postgres:postgres@127.0.0.1:5433/drcollab?schema=public";
    const devRes = validateTestDatabaseTarget(devDbUrl, { expectedMode: "local" });
    expect(devRes.ok).toBe(false);
    expect(devRes.error).toMatch(/must strictly be 'drcollab_test'/i);

    const wrongSchemaUrl = "postgresql://postgres:postgres@127.0.0.1:5433/drcollab_test?schema=test_runner";
    const schemaRes = validateTestDatabaseTarget(wrongSchemaUrl, { expectedMode: "local" });
    expect(schemaRes.ok).toBe(false);
    expect(schemaRes.error).toMatch(/must be 'public'/i);
  });

  it("enforces expectedMode='staging' and rejects local URLs", () => {
    process.env.NODE_ENV = "test";
    const res = validateTestDatabaseTarget(validLocalUrls[0], {
      directUrl: validLocalUrls[0],
      expectedMode: "staging",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Staging test mode requires the dedicated staging Supabase URL/i);
  });
});
