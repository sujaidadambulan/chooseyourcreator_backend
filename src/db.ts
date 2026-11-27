import { PrismaClient } from "@prisma/client";

// Ensure a single shared PrismaClient singleton per process
declare global {
  // eslint-disable-next-line no-var
  var __CYC_PRISMA__: PrismaClient | undefined;
}

export const prisma =
  global.__CYC_PRISMA__ ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  global.__CYC_PRISMA__ = prisma;
}

/** Release all active database connections during shutdown. */
export async function disconnectDatabase(): Promise<void> {
  try {
    await prisma.$disconnect();
  } catch (error) {
    console.error("[db] Error during prisma.$disconnect():", error);
  }
}
