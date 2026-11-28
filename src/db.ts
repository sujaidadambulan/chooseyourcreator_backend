import { PrismaClient } from "@prisma/client";
import { beginPrismaQueryWork } from "./test-work-tracker.js";

// Ensure a single shared PrismaClient singleton per process
declare global {
  // eslint-disable-next-line no-var
  var __CYC_PRISMA__: PrismaClient | undefined;
}

const basePrisma =
  global.__CYC_PRISMA__ ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  global.__CYC_PRISMA__ = basePrisma;
}

function formatSafePrismaError(error: unknown): string {
  const redact = (text: string) =>
    text
      .replace(/postgres(?:ql)?:\/\/\S+/gi, "[REDACTED_DB_URL]")
      .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, "[REDACTED_EMAIL]")
      .replace(/\b[a-f0-9]{32,}\b/gi, "[REDACTED_TOKEN]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);

  if (!(error instanceof Error)) {
    return redact(String(error));
  }
  const code = (error as { code?: unknown }).code;
  const codePart = typeof code === "string" && code ? ` code=${code}` : "";
  return `${error.name}${codePart}: ${redact(error.message)}`;
}

function createTrackedPrismaClient(client: PrismaClient) {
  return client.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const opLabel = `${model ?? "unknown"}.${operation}`;
          const endQuery = beginPrismaQueryWork(opLabel);
          const startedAt = Date.now();
          try {
            const result = await query(args);
            const durationMs = Date.now() - startedAt;
            console.log(
              `[db-test-diagnostic] Prisma ${opLabel} status=ok duration=${durationMs}ms`,
            );
            return result;
          } catch (error) {
            const durationMs = Date.now() - startedAt;
            console.error(
              `[db-test-diagnostic] Prisma ${opLabel} status=error duration=${durationMs}ms (${formatSafePrismaError(error)})`,
            );
            throw error;
          } finally {
            endQuery();
          }
        },
      },
    },
  });
}

export const prisma = (
  process.env.NODE_ENV === "test" ? createTrackedPrismaClient(basePrisma) : basePrisma
) as PrismaClient;

/** Release all active database connections during shutdown. */
export async function disconnectDatabase(): Promise<void> {
  try {
    await prisma.$disconnect();
  } catch (error) {
    console.error("[db] Error during prisma.$disconnect():", error);
  }
}
