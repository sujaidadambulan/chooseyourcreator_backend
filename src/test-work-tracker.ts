/**
 * test-work-tracker.ts
 *
 * Leaf module (zero imports from application code) that owns test-lifecycle
 * concurrency counters and drain barriers so cleanupTestDatabase() and test
 * teardown never race with in-flight HTTP requests, async middleware,
 * route handlers, or Prisma queries.
 *
 * NOTE: Tracks HTTP request lifecycles, instrumented async middleware
 * (requireUser), asyncHandler route promises, and Prisma model operations.
 * Arbitrary detached background promises (e.g. unawaited fire-and-forget tasks)
 * are NOT automatically tracked unless explicitly registered via trackWork().
 */

export interface WorkTrackerSnapshot {
  activeRequestCount: number;
  activeHandlerCount: number;
  activePrismaQueryCount: number;
}

interface DrainWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let activeRequestCount = 0;
let activeHandlerCount = 0;
let activePrismaQueryCount = 0;
let nextPrismaOpId = 1;
const activePrismaOps = new Map<number, { label: string; startedAt: number }>();

const drainWaiters = new Set<DrainWaiter>();

function isIdle(): boolean {
  return activeRequestCount === 0 && activeHandlerCount === 0 && activePrismaQueryCount === 0;
}

function notifyDrainWaitersIfIdle(): void {
  if (!isIdle() || drainWaiters.size === 0) return;

  for (const waiter of Array.from(drainWaiters)) {
    if (!isIdle()) return;
    waiter.resolve();
  }
}

export function getWorkTrackerSnapshot(): WorkTrackerSnapshot {
  return {
    activeRequestCount,
    activeHandlerCount,
    activePrismaQueryCount,
  };
}

/**
 * Begin tracking an HTTP request lifecycle (from app entry to finish/close).
 * Returns an idempotent end function that decrements at most once.
 */
export function beginRequestWork(): () => void {
  activeRequestCount += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (activeRequestCount > 0) {
      activeRequestCount -= 1;
    }
    notifyDrainWaitersIfIdle();
  };
}

/**
 * Begin tracking an async middleware or asyncHandler execution.
 * Returns an idempotent end function that decrements at most once.
 */
export function beginHandlerWork(): () => void {
  activeHandlerCount += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (activeHandlerCount > 0) {
      activeHandlerCount -= 1;
    }
    notifyDrainWaitersIfIdle();
  };
}

/**
 * Begin tracking a Prisma model operation.
 * Returns an idempotent end function that decrements at most once.
 */
export function beginPrismaQueryWork(label = "unknown.unknown"): () => void {
  const opId = nextPrismaOpId++;
  activePrismaQueryCount += 1;
  activePrismaOps.set(opId, { label, startedAt: Date.now() });
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activePrismaOps.delete(opId);
    if (activePrismaQueryCount > 0) {
      activePrismaQueryCount -= 1;
    }
    notifyDrainWaitersIfIdle();
  };
}

/**
 * Explicitly register an arbitrary async task with the handler counter so
 * drainPendingApplicationWork() waits for it before cleanup/disconnect.
 */
export async function trackWork<T>(work: Promise<T>): Promise<T> {
  const endWork = beginHandlerWork();
  try {
    return await work;
  } finally {
    endWork();
  }
}

/**
 * Wait until all tracked HTTP requests, async middlewares/handlers, and
 * Prisma model queries have settled, or reject with a diagnostic snapshot
 * on timeout. Removes the waiter and clears its timer on both resolution
 * and timeout.
 */
export function drainPendingApplicationWork(timeoutMs = 5000): Promise<void> {
  if (isIdle()) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let waiter: DrainWaiter;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      drainWaiters.delete(waiter);
      const snapshot = getWorkTrackerSnapshot();
      const now = Date.now();
      const pendingPrismaDetails = Array.from(activePrismaOps.values())
        .map((op) => `${op.label} elapsed=${now - op.startedAt}ms`)
        .join(", ");
      const prismaDetailPart = pendingPrismaDetails
        ? `, activePrismaOps=[${pendingPrismaDetails}]`
        : "";
      reject(
        new Error(
          `[test-work-tracker] Timed out waiting for pending application work after ${timeoutMs}ms ` +
            `(activeRequestCount=${snapshot.activeRequestCount}, ` +
            `activeHandlerCount=${snapshot.activeHandlerCount}, ` +
            `activePrismaQueryCount=${snapshot.activePrismaQueryCount}${prismaDetailPart})`,
        ),
      );
    }, timeoutMs);

    waiter = {
      resolve: () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        drainWaiters.delete(waiter);
        resolve();
      },
      reject: (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        drainWaiters.delete(waiter);
        reject(error);
      },
      timer,
    };

    drainWaiters.add(waiter);
  });
}

export class StaleTestLifecycleError extends Error {
  constructor(
    public readonly testName: string,
    public readonly lifecycleId: number,
    public readonly operation: string,
    public readonly reason: string,
  ) {
    super(
      `[test-lifecycle] Blocked '${operation}' for inactive test '${testName}' (#${lifecycleId}): ${reason}`,
    );
    this.name = "StaleTestLifecycleError";
  }
}

export interface TestLifecycle {
  readonly id: number;
  readonly name: string;
  readonly isActive: () => boolean;
  readonly assertActive: (operation?: string) => void;
  readonly deactivate: (reason?: string) => void;
}

let nextLifecycleId = 1;

/**
 * Create an isolated per-test lifecycle token. Deactivating one token never
 * affects any other test's token.
 */
export function createTestLifecycle(name: string): TestLifecycle {
  const id = nextLifecycleId++;
  let active = true;
  let deactivationReason = "active";

  return {
    id,
    name,
    isActive: () => active,
    assertActive: (operation = "operation") => {
      if (!active) {
        throw new StaleTestLifecycleError(name, id, operation, deactivationReason);
      }
    },
    deactivate: (reason = "test ended") => {
      if (!active) return;
      active = false;
      deactivationReason = reason;
    },
  };
}
