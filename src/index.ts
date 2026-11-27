import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { apiRoot, assertSafeProductionConfig, config } from "./config.js";
import { disconnectDatabase, prisma } from "./db.js";
import { applyProductionMigrations, ensurePostgres, verifyDatabaseConnection } from "./ensure-db.js";

async function main() {
  assertSafeProductionConfig();
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = config.databaseUrl;
  applyProductionMigrations();
  await ensurePostgres();
  await verifyDatabaseConnection();
  const { createApp } = await import("./app.js");
  const userCount = await prisma.user.count();
  if (userCount === 0) {
    const seedPath = path.join(apiRoot, "prisma", "seed.ts");
    if (fs.existsSync(seedPath)) {
      const seed = await import("../prisma/seed.js");
      await seed.seedDatabase();
    }
  }
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`ChooseYourCreator API listening on port ${config.port}`);
  });

  let isShuttingDown = false;

  const shutdown = (signal: string) => {
    if (isShuttingDown) {
      console.log(`[server] Shutdown already in progress. Ignoring duplicate signal ${signal}.`);
      return;
    }
    isShuttingDown = true;
    console.log(`[server] Received ${signal}. Starting graceful shutdown...`);

    // Safe 15s shutdown timer: allow active in-flight requests to drain
    // while guaranteeing exit before Voroa's platform SIGKILL window.
    const shutdownTimeout = setTimeout(() => {
      console.error("[server] Graceful shutdown timed out after 15s. Forcefully terminating.");
      server.closeAllConnections();
      void disconnectDatabase().finally(() => process.exit(1));
    }, 15_000);
    shutdownTimeout.unref();

    // 1. Close idle keep-alive connections immediately
    server.closeIdleConnections?.();

    // 2. Stop accepting new requests and drain active requests
    server.close(async (err) => {
      clearTimeout(shutdownTimeout);
      if (err) {
        console.error("[server] Error while closing HTTP server:", err);
      } else {
        console.log("[server] HTTP server closed. In-flight requests drained.");
      }

      // 3. Disconnect Prisma after all HTTP requests have finished
      try {
        console.log("[server] Disconnecting database...");
        await disconnectDatabase();
        console.log("[server] Database disconnected cleanly. Exiting.");
        process.exit(0);
      } catch (dbErr) {
        console.error("[server] Error disconnecting database during shutdown:", dbErr);
        process.exit(1);
      }
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
