# Phase 2A — Final Regression Testing & Benchmark Execution Plan

---

## 1. Safety, Environment & Staging Database Verification

### 1.1. Invariant Confirmations
- **Source Code Invariants:** Zero source files have been modified. The four uncommitted Phase 2A files (`src/app.ts`, `src/auth.ts`, `src/routes/payments.ts`, and `src/routes/messages.ts`) remain strictly untouched.
- **Git Invariants:** Zero Git commands executed (no worktrees created or removed, no commits, rebases, stashes, checkouts, or resets). Uncommitted Phase 2A changes remain intact on branch `perf-phase-2a`.
- **Runtime Configuration Invariants:** No environment variables modified, `DATABASE_URL` untouched, `connection_limit` remains exactly 5, and no migrations or deployments executed.
- **Execution Boundary:** No tests or benchmarks have been run. No connections have been opened to any database.

### 1.2. Fail-Closed Staging Database Verification
All benchmark and regression test runs are strictly restricted to an **explicitly approved staging/test database instance**. **Benchmarks and load tests must NEVER be executed against production.**

- **Strict Allowlist Requirement:**
  Verification must check against an exact allowlist of approved staging/test database hosts and project references, not merely keyword or database-name substrings.
  ```text
  APPROVED_STAGING_HOSTS = [
    <EXPLICIT_STAGING_HOST_PREREQUISITE>
  ]
  APPROVED_STAGING_PROJECT_REFS = [
    <EXPLICIT_STAGING_PROJECT_REF_PREREQUISITE>
  ]
  ```
- **Prerequisite Marking:**
  Because the exact approved staging database host and project reference have not yet been provided by the user, **staging verification is marked as an unresolved PREREQUISITE**. No tests or benchmarks may execute until the exact approved host and project reference are populated into the allowlist and explicitly approved.
- **Fail-Closed Verification Procedure (Zero Credential Leakage):**
  1. Both the test runner harness and the target backend process must programmatically parse their active connection string and resolve the database target.
  2. The target host and project reference must match an entry in the exact allowlist.
  3. If the resolved target host or project reference is ambiguous, unidentified, or resolves to production $\to$ **immediately abort startup**.
  4. Both the test harness and the backend under test must be verified to target the **exact same approved staging database**.
  5. Checking `NODE_ENV === "test"` or `NODE_ENV === "staging"` is an additional secondary check only; it does not replace the host allowlist.
  6. **Zero Credential Exposure:** Database passwords, tokens, full connection strings, or unmasked URLs must **never** be printed to logs, console, or artifacts. Connection string URLs must be masked before logging (e.g. `DATABASE_URL.replace(/:[^:@]+@/, ":***@")`).

---

## 2. Path Sanitization Design & Status (PERF-04)

> [!IMPORTANT]
> **Implementation Prerequisite Note on PERF-04:**
> Test case **PERF-04 (Sanitized Path & Redaction Verification) is explicitly BLOCKED on the current working-tree code.**
> In the current `backend/src/app.ts`, the performance middleware logs `req.path` directly (which includes raw route identifiers). Test PERF-04 is explicitly designated as a **verification specification for the proposed path sanitizer**, and will only pass once the sanitizer is authorized, reviewed, and integrated into `app.ts`. Do not implement the sanitizer now.

### 2.1. Sanitizer Specification
1. **Tier 1 (Known Route Templates):** Matches known API route prefixes and normalizes them to static parameter templates (e.g., `/api/conversations/:id/messages`, `/api/campaigns/:id/applications`).
2. **Tier 2 (Conservative Allowlist Fallback):** For unmatched/unknown API routes, preserves only explicitly allowlisted static segments (`api`, `v1`, `v2`, `auth`, `health`, `contact`, `campaigns`, `conversations`, `messages`, `payments`, `submissions`, `agreements`, `notifications`, `collaborations`, `invitations`, `applications`, `discovery`, `files`, `brand`, `creator`, `work`, `logo`, `banner`, `avatar`, `webhook`, `initial`). Every unrecognized segment is redacted to `:id` regardless of length or casing (safely catching short custom IDs, encoded IDs, numeric IDs, CUIDs, CUID2s, ObjectIDs, and UUIDs).
3. **URL-Decoding & Malformed Path Handling:** Wraps path segment processing in `try/catch` with `decodeURIComponent`. If decoding fails or a malformed URI is provided, safe allowlist normalization or fallback to `:id` occurs without crashing.
4. **Strict Boundary Filtering:** Evaluates path pathname before query parameters (`split(/[?#]/)[0]`). Defensively rejects any path that is not exactly `"/api"` or does not start with `"/api/"` (safely blocking `/apix` and `/api-test`).
5. **Fail-Safe Guarantee:** If any unexpected error occurs, returns safe constant `"/api/:unknown"`, never leaking the raw input string. Query parameters are never logged.

---

## 3. Comprehensive Regression Test Matrix

| Test ID | Area | Scenario | Method | Approval Status |
|---|---|---|---|---|
| **PAY-01** | Payments | Brand user list payments (multi-item) | Automated (Supertest) | Approved in principle |
| **PAY-02** | Payments | Creator user list payments (multi-item) | Automated (Supertest) | Approved in principle |
| **PAY-03** | Payments | Brand/Creator user with 0 payments (fast path) | Automated (Supertest) | Approved in principle |
| **PAY-04** | Payments | Agreement & collaboration enrichment mapping parity | Automated (Supertest) | Approved in principle |
| **PAY-05** | Payments | Approved submission & release eligibility logic matrix (7 states) | Automated (Unit/Integration) | Approved in principle |
| **PAY-06** | Payments | User without brand or creator profile (`where: { creatorId: "none" }`) | Automated (Supertest + App Prisma Spy) | Approved in principle |
| **CONV-01**| Conversations | Brand user list conversations | Automated (Supertest) | Approved in principle |
| **CONV-02**| Conversations | Creator user list conversations | Automated (Supertest) | Approved in principle |
| **CONV-03**| Conversations | User with 0 conversations (fast path) | Automated (Supertest) | Approved in principle |
| **CONV-04**| Conversations | Profile, collaboration & payment status enrichment parity | Automated (Supertest) | Approved in principle |
| **CONV-05**| Conversations | Latest-message ordering (`_latestTime` descending) | Automated (Supertest) | Approved in principle |
| **CONV-06**| Conversations | Separate deduplication assertions for `collaboration` and `payment` | Automated (Supertest + App Prisma Spies) | Approved in principle (subject to fixture & spy verification) |
| **MSG-01** | Messages | Brand participant access | Automated (Supertest) | Approved in principle |
| **MSG-02** | Messages | Authorized creator access (direct shortcut with verified allowed status e.g. `"ACCEPTED"`) | Automated (Supertest) | Approved in principle |
| **MSG-03** | Messages | Authorized creator access (fallback helper with verified allowed status e.g. `"COMPLETED"`) | Automated (Supertest) | Approved in principle |
| **MSG-04** | Messages | Unauthorized creator access (`403 Forbidden` on `"APPLIED"` / `"REJECTED"`) | Automated (Supertest) | Approved in principle |
| **MSG-05** | Messages | Non-participant access (`404 Not Found`) | Automated (Supertest) | Approved in principle |
| **MSG-06** | Messages | Missing collaboration record (`403` via fallback) | Automated (Supertest) | Approved in principle |
| **MSG-07A**| Messages | Mismatched campaign brandId with NO other allowed collaboration (`403`) | Automated (Supertest) | Approved in principle |
| **MSG-07B**| Messages | Mismatched campaign brandId WITH another genuinely allowed collaboration (`200`) | Automated (Supertest) | Approved in principle |
| **MSG-08** | Messages | Zero query execution on message history prior to auth (spy count = 0) | Automated (Prisma Spy) | Approved in principle |
| **MSG-09** | Messages | Brand opens conversation with missing collaboration (`200`, `collaboration: null`) | Automated (Supertest) | Approved in principle |
| **PERF-01**| Instrumentation | API route logging trigger (`/api` and `/api/...`) | Automated (Stdout Spy) | Approved in principle |
| **PERF-02**| Instrumentation | Non-API route filtering (e.g., `/`, `/favicon.ico`) | Automated (Stdout Spy) | Approved in principle |
| **PERF-03**| Instrumentation | Error response timing & status capture (`401`, `403`, `404`) | Automated (Stdout Spy) | Approved in principle |
| **PERF-04**| Instrumentation | Zero sensitive data & zero raw IDs in logs | Automated (Regex Scan) | **BLOCKED** — Sanitizer implementation & review required |
| **PERF-05**| Instrumentation | Negative path filtering (`/apix` and `/api-test` emit NO logs) | Automated (Stdout Spy) | Approved in principle |
| **BENCH-01**| Benchmark | Empirical Baseline vs. Phase 2A Performance Protocol | Automated Harness (Staging DB) | **CONDITIONAL** — Staging verification & safeguards required |

---

## 4. Test Specifications & Sanitized Evidence Requirements

### 4.1. Test Case CONV-06: Separate Deduplication Assertions on Application's Prisma Instance
- **Preconditions:** Valid fixture seeding two distinct conversation records that share the identical `campaignId` and `creatorId`, with associated Collaboration and Payment records.
- **Spy Setup:** Spies must attach directly to the singleton `prisma` instance imported from `backend/src/db.js` used by `routes/messages.ts`:
  ```typescript
  import { prisma } from "../db.js";

  const collabFindManySpy = vi.spyOn(prisma.collaboration, "findMany");
  const paymentFindManySpy = vi.spyOn(prisma.payment, "findMany");
  ```
- **Execution:** Send `GET /api/conversations`.
- **Expected Result:**
  - Status `200 OK`. Both conversations returned in response array and correctly enriched.
- **Separate Deduplication Assertions:**
  1. **Collaboration Query Assertion:**
     ```typescript
     expect(collabFindManySpy).toHaveBeenCalled();
     const collabArgs = collabFindManySpy.mock.calls[0][0];
     // Assert exact Prisma query shape: OR condition contains exactly one unique pair
     expect(collabArgs.where.OR).toHaveLength(1);
     expect(collabArgs.where.OR[0]).toEqual({
       campaignId: seededCampaignId,
       creatorId: seededCreatorId,
     });
     ```
  2. **Payment Query Assertion:**
     ```typescript
     expect(paymentFindManySpy).toHaveBeenCalled();
     const paymentArgs = paymentFindManySpy.mock.calls[0][0];
     // Assert exact Prisma query shape: OR condition contains exactly one unique pair and INITIAL_HELD type
     expect(paymentArgs.where.type).toBe("INITIAL_HELD");
     expect(paymentArgs.where.OR).toHaveLength(1);
     expect(paymentArgs.where.OR[0]).toEqual({
       campaignId: seededCampaignId,
       creatorId: seededCreatorId,
     });
     ```
  3. **Zero Sensitive Leakage:** Zero SQL connection strings, credentials, or raw database records printed to stdout.

### 4.2. Test Case PAY-06: User Without Brand or Creator Profile
- **Preconditions:** Authenticated user session where `brandProfile = null` and `creatorProfile = null` (e.g. admin or incompletely onboarded user).
- **Spy Setup:** `const findManySpy = vi.spyOn(prisma.payment, "findMany");` attached to the application's singleton `prisma` instance from `backend/src/db.js`.
- **Execution:** Send `GET /api/payments`.
- **Expected Result & Assertions:**
  1. Response status is strictly `200 OK`.
  2. Response body is strictly `{"payments":[]}`.
  3. Primary payment query is executed with `where: { creatorId: "none" }`:
     ```typescript
     expect(findManySpy).toHaveBeenCalledWith(
       expect.objectContaining({
         where: { creatorId: "none" },
       })
     );
     ```
  4. Fast-path triggers: zero enrichment queries (`creatorProfile`, `agreement`, `collaboration`, `submission`) are executed.
  5. Stdout log captures: `[perf] GET /api/payments status=200 total=...ms auth=...ms primary=...ms enrich=0ms (0 items)`.

### 4.3. Test Case MSG-02, MSG-03, MSG-04 (Exact Source Status Verification)
Source statuses in `backend/src/routes/messages.ts`:
- `CREATOR_ALLOWED_COLLAB_STATUSES`: `"ACCEPTED"`, `"AGREEMENT_PENDING"`, `"PAYMENT_PENDING"`, `"ACTIVE"`, `"CONTENT_SUBMITTED"`, `"PAYMENT_REQUESTED"`, `"COMPLETED"`.
- Disallowed statuses: `"APPLIED"`, `"REJECTED"`, `"TERMINATED"`, or non-existent.
- **MSG-02:** Tests direct shortcut pass with status `"ACCEPTED"`, verifying exactly 1 collaboration query.
- **MSG-03:** Tests active collaboration status `"APPLIED"` (shortcut fails) with secondary collaboration status `"COMPLETED"` for same brand (fallback succeeds $\to 200$).
- **MSG-04:** Tests status `"APPLIED"` with no other collaborations for brand (shortcut fails, fallback fails $\to 403$). Prisma spy confirms `prisma.message.findMany` is never called.

### 4.4. Test Case MSG-07A & MSG-07B (Brand Mismatch Verification)
- **MSG-07A:** Active collaboration has `collaboration.campaign.brandId !== conversation.brandId`, and creator has no other allowed collaboration with `conversation.brandId`. Shortcut rejected $\to$ fallback rejects $\to 403$.
- **MSG-07B:** Active collaboration has mismatched brandId, but creator has another genuinely allowed collaboration with `conversation.brandId` in status `"ACTIVE"`. Shortcut rejected $\to$ fallback grants access $\to 200$.

### 4.5. Test Case PERF-04 (Path Sanitization Blocker)
- **Status:** **BLOCKED** until sanitizer is implemented and approved.
- **Scope:** Verifies that raw UUIDs, CUIDs, CUID2s, 24-character hex ObjectIDs, numeric IDs, short custom IDs, URL-encoded segments, query strings, and unmatched route tokens are redacted to `:id` and never logged.

### 4.6. Test Case PERF-05 (Negative Path Filtering)
- Requests to `GET /apix`, `GET /api-test`, and `GET /apipath` must be blocked by the middleware condition `if (path !== "/api" && !path.startsWith("/api/")) return;` and emit **zero** `[perf]` log entries.

---

## 5. Benchmark Protocol & Safeguards (Staging Database Only)

### 5.1. Three-Stage Benchmark Protocol

The benchmark executes across **three distinct load stages** against the staging database only:

| Stage | Concurrency ($C_{\text{max}}$) | Target Launch Rate ($R_{\text{launch}}$) | Sample Size ($N$) | Stage Objective |
|---|---|---|---|---|
| **Stage 1 (Conservative)** | $C = 1$ | 5 requests / second (1 request every 200 ms) | 100 requests | Isolated single-stream latency without connection queue delay |
| **Stage 2 (Moderate Load)** | $C = 5$ | 15 requests / second (1 request every 66.6 ms) | 150 requests | Full Prisma pool saturation (`connection_limit = 5`) |
| **Stage 3 (Peak Pool Pressure)** | $C = 10$ | 20 requests / second (1 request every 50 ms) | 150 requests | Bounded 2-by-2 vs. waterfall queue contention behavior |

### 5.2. Independent Semaphore & Rate Limiter Architecture
The benchmark harness must implement two independent control mechanisms:
1. **Global Request-Rate Limiter:** Dispatches requests at fixed time intervals (using high-resolution timers) to achieve the target launch rate ($R_{\text{launch}}$), independent of request completion.
2. **Global Concurrency Semaphore:** Tracks in-flight HTTP requests and enforces the maximum concurrent connection ceiling ($C_{\text{max}}$). If in-flight requests reach $C_{\text{max}}$, new launches are queued or held until a worker completes.

### 5.3. Benchmark Metrics Recorded
For each stage, the harness records:
- **Target Launch Rate ($R_{\text{target}}$)** vs. **Actual Achieved Launch Rate ($R_{\text{actual}}$):** Scheduled vs. dispatched requests over launch duration.
- **Launch Duration:** Total time required to dispatch all $N$ requests.
- **Observed Peak In-Flight Concurrency ($C_{\text{peak}}$):** Maximum simultaneous in-flight requests recorded during the stage.
- **Completion Throughput ($T_{\text{completion}}$):** All completed HTTP responses (2xx, 3xx, 4xx, 5xx) per second ($N_{\text{completed}} / T_{\text{totalElapsed}}$).
- **Successful 2xx Throughput ($T_{\text{2xx}}$):** Successfully completed `2xx` HTTP responses per second ($N_{\text{2xx}} / T_{\text{totalElapsed}}$).
- **Failed Requests & Timeouts:** Counts of connection errors, timeouts, or socket hangs.
- **Exact Status Distribution:** Counts for `200`, `304`, `400`, `401`, `403`, `404`, `429`, `500`, `504`.
- **Client-Side Latency Metrics:** Client-measured round-trip latency at **p50** (median) and **p95** percentiles.
- **Backend Latency Metrics:** `total` p50/p95, `auth` p50, and `backend non-auth` p50/p95 ($T_{\text{backend}} - T_{\text{auth}}$).
- **Component Breakdown Timings:** Separately reported $T_{\text{primary}}$ vs. $T_{\text{enrich}}$ (Payments/Conversations) and $T_{\text{conv}}$ vs. $T_{\text{details}}$ (Messages).

### 5.4. Benchmark Validity Tolerance
- Prior to execution, an acceptable launch-rate tolerance of **$\pm 10\%$** is established (e.g. Stage 1 must achieve $4.5 - 5.5\text{ RPS}$; Stage 2 must achieve $13.5 - 16.5\text{ RPS}$; Stage 3 must achieve $18.0 - 22.0\text{ RPS}$).
- If the actual achieved launch rate falls outside this tolerance (due to client-side CPU throttling, event-loop starvation, or network backpressure), the stage is marked **INVALID OR INCONCLUSIVE** and cannot be used for baseline comparison.

### 5.5. Single-429 Invalidation Rule
- If **a single `429 Too Many Requests`** status code is received at any point during any benchmark stage:
  1. The benchmark run is **immediately aborted and invalidated**.
  2. The entire dataset for that run is discarded.
  3. The harness pauses for 300 seconds to allow rate-limit windows to reset.
  4. The benchmark restarts from the beginning at a **lower fixed request-launch rate** (e.g. reduced by 50%).
  5. Measurements from different launch rates are **strictly never combined or averaged**.

### 5.6. Sequential Isolation with Fresh Backend-Process Start
Benchmarks run against the staging database in sequential order with fresh backend-process starts:
1. **Run 1 (Baseline `main`):**
   - Fresh backend-process start on port 5001.
   - Warm-up: 10 sequential requests.
   - Execute Stage 1 $\to$ Stage 2 $\to$ Stage 3.
   - Graceful shutdown of baseline process.
   - 60-second database cool-down / idle window.
2. **Run 2 (Phase 2A `perf-phase-2a`):**
   - Fresh backend-process start on port 5000.
   - Warm-up: 10 sequential requests.
   - Execute Stage 1 $\to$ Stage 2 $\to$ Stage 3.
   - Graceful shutdown of Phase 2A process.
   - 60-second database cool-down / idle window.
3. **Run 3 (Reverse-Order Run: Phase 2A first, then Baseline):**
   - Fresh backend-process start for Phase 2A $\to$ Warm-up $\to$ Stages 1–3 $\to$ Shutdown.
   - 60-second database cool-down window.
   - Fresh backend-process start for Baseline $\to$ Warm-up $\to$ Stages 1–3 $\to$ Shutdown.
- *Order-Bias Note:* Reverse-order testing detects warm-up and execution-order drift. It does not eliminate external cross-region network transit jitter (India $\to$ Tokyo), but isolates code execution differences.

---

## 6. Build & Dependency Parity Protocol

### 6.1. Pre-Build Working-Tree Verification
Before executing builds or dependency operations, verify that the four modified Phase 2A source files remain uncommitted and intact:
```powershell
git -C "C:\Users\sujai\OneDrive\Desktop\collabroots\backend" status --short
```
Output must confirm exactly:
```text
 M src/app.ts
 M src/auth.ts
 M src/routes/messages.ts
 M src/routes/payments.ts
```

### 6.2. 5-Point Parity Verification Commands (Audit-Only)
```powershell
# 1. Compare package.json hashes
$pkgWorking = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend\package.json").Hash
$pkgBaseline = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main\package.json").Hash
if ($pkgWorking -ne $pkgBaseline) { throw "package.json mismatch between worktrees" }

# 2. Compare package-lock.json hashes
$lockWorking = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend\package-lock.json").Hash
$lockBaseline = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main\package-lock.json").Hash
if ($lockWorking -ne $lockBaseline) { throw "package-lock.json mismatch between worktrees" }

# 3. Compare schema.prisma hashes
$schemaWorking = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend\prisma\schema.prisma").Hash
$schemaBaseline = (Get-FileHash "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main\prisma\schema.prisma").Hash
if ($schemaWorking -ne $schemaBaseline) { throw "schema.prisma mismatch between worktrees" }

# 4. Record Node.js and npm versions independently in both worktrees
cd "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main"
$nodeBaseline = node -v
$npmBaseline = npm -v

cd "C:\Users\sujai\OneDrive\Desktop\collabroots\backend"
$nodeWorking = node -v
$npmWorking = npm -v

if ($nodeBaseline -ne $nodeWorking) { throw "Node.js version mismatch" }
if ($npmBaseline -ne $npmWorking) { throw "npm version mismatch" }

# 5. Run Prisma Client generation in both worktrees prior to builds
cd "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main"
npx prisma generate
npm run build

cd "C:\Users\sujai\OneDrive\Desktop\collabroots\backend"
npx prisma generate
npm run build
```

### 6.3. Post-Build Working-Tree Verification
After building, re-verify `git status --short` in `backend` to ensure that compiling `dist/` or generating Prisma client files did not alter, stash, or overwrite the uncommitted changes in `src/app.ts`, `src/auth.ts`, `src/routes/messages.ts`, or `src/routes/payments.ts`.

---

## 7. Worktree Removal Safety Verification

> [!CAUTION]
> **Worktree cleanup is NOT APPROVED at this stage.**
> Creation and removal of the isolated baseline worktree require separate explicit user authorization. No worktrees will be created or removed now.

When worktree removal is explicitly authorized in the future, the following verification steps are mandatory:
1. **Verify Exact Worktree Path:** Confirm path is strictly `C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main`.
2. **Inspect Worktree List:** Confirm `backend-baseline-main` is listed as a separate worktree:
   ```powershell
   git -C "C:\Users\sujai\OneDrive\Desktop\collabroots\backend" worktree list
   ```
3. **Verify Clean Status in Baseline:**
   ```powershell
   git -C "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main" status --porcelain
   ```
   Must return empty output. If any modified or untracked files are present, stop and do not remove.
4. **Safe Removal Command (Never Use Force `-f`):**
   ```powershell
   git -C "C:\Users\sujai\OneDrive\Desktop\collabroots\backend" worktree remove "C:\Users\sujai\OneDrive\Desktop\collabroots\backend-baseline-main"
   ```
5. **Post-Removal Verification:**
   ```powershell
   git -C "C:\Users\sujai\OneDrive\Desktop\collabroots\backend" status --short
   ```
   Confirms all uncommitted Phase 2A changes in `backend` remain untouched.

---

## 8. Final Approval Matrix

| Milestone / Component | Status | Condition / Requirement |
|---|---|---|
| **PAY-01 to PAY-06** | **Approved in principle** | Ready for execution upon test runner authorization |
| **CONV-01 to CONV-06** | **Approved in principle** | Subject to valid fixtures and Prisma spy verification |
| **MSG-01 to MSG-09** | **Approved in principle** | Ready for execution upon test runner authorization |
| **PERF-01 to PERF-03** | **Approved in principle** | Ready for execution upon test runner authorization |
| **PERF-04** | **BLOCKED** | Implementation & diff review of route-aware sanitizer required first |
| **PERF-05** | **Approved in principle** | Ready for execution upon test runner authorization |
| **BENCH-01** | **CONDITIONAL** | Approved staging database verification & benchmark safeguards required |
| **Worktree Cleanup** | **NOT APPROVED** | Separate explicit user approval required |
| **Production Deployment** | **NOT APPROVED** | Separate explicit user approval required |
