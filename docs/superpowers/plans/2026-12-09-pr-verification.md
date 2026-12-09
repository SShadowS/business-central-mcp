# PR Verification Against Live BC Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A PR cannot be merged through GitHub until its exact head commit, containing current `master`, has passed typecheck, unit and integration against Cronus28; the session-end path and the tool wrapper get real coverage.

**Architecture:** A maintainer-run `scripts/verify-pr.ts` verifies a PR head in a detached worktree and posts the commit status `verify (Cronus28)`; branch protection requires it. The lazy tool wrapper moves out of both `main()`s into `src/mcp/lazy-tools.ts` with a unit test over the real `BCWebSocket`. A new integration test ends a BC session server side through `Remove-NAVServerSession`. The integration harness stops testing master's code from worktrees and stops sharing `sshadows`.

**Tech Stack:** TypeScript (ESM, `.js` imports), vitest, `@modelcontextprotocol/sdk` client, `gh` CLI, PowerShell 7 + BcContainerHelper, Docker.

**Spec:** `docs/superpowers/specs/2026-12-08-pr-verification-design.md`

## Precondition

PR #74 (`SessionManager.recoverAfterFatal`, `InputValidationError` in `ExecuteActionOperation`) is merged into `master` before Task 2 and Task 3 start. Task 1 does not depend on it. If #74 is still open, do Task 1 and stop.

## Global Constraints

- Context string is exactly `verify (Cronus28)`.
- New BC users: `bcmcp_endpoint` and `bcmcp_sessionend`, password `1234`, SUPER, provisioned by `scripts/provision-test-users.ps1`.
- Env names: `BC_ENDPOINT_USER` (default `bcmcp_endpoint`), `BC_CONTAINER` (Cronus28 in `verify-pr`).
- The dedicated users are set only inside their own test files and the spawned server's env, never in the vitest worker's `process.env`.
- Integration tier never modifies a record. No destructive tier in `verify-pr`.
- No auto-retry of failed tests anywhere.
- The script never uses `git branch -D`, `git stash drop`, `rm -rf` outside cwd or `git checkout --`.
- `npm run typecheck` after every task; `.js` extensions in imports; `makeTestBCConfig` for test configs.
- Status description max 140 chars.

## Review Focus

1. A stale server from an earlier run still listening: the endpoint test must never talk to it (free port per run, so a stale one is simply ignored). Covered by Task 1's free-port helper test.
2. Session-end test running where `BC_CONTAINER` is set but BcContainerHelper is missing: must skip, not fail. Covered by Task 4's skip probe.
3. `verify-pr` on an integration JSON where the session-end test is `skipped` or absent: must post `failure`. Covered by Task 5's `decideStatus` tests.
4. A PR head that does not contain `origin/master`: refused before any status is posted. Covered by Task 5's step order (check before `pending`).
5. A `PROTOCOL_ERROR` on a still-alive session passes through unchanged (no spurious `SESSION_LOST`). Covered by Task 3's fourth test.

---

### Task 1: Harness fixes (spawn helper, endpoint user)

**Files:**
- Create: `tests/integration/helpers/spawn-server.ts`
- Create: `tests/unit/spawn-server-helpers.test.ts`
- Modify: `tests/integration/mcp-endpoint.test.ts`
- Modify: `tests/integration/connection.test.ts:15-21`
- Modify: `scripts/provision-test-users.ps1:13`
- Modify: `CLAUDE.md` (Testing Strategy: "Stale Server Process" and "Residual risk" paragraphs)

**Interfaces:**
- Produces (in `spawn-server.ts`):
  - `REPO_ROOT: string` (from `import.meta.url`, two levels up from `tests/integration/helpers`)
  - `freePort(): Promise<number>` (`net.createServer().listen(0)`, read port, close)
  - `spawnNode(args: string[], env: NodeJS.ProcessEnv): ChildProcess` (spawns `process.execPath` with `cwd: REPO_ROOT`, no shell, stdio piped)
  - `killTree(child: ChildProcess): Promise<void>` (Windows: `taskkill /PID <pid> /T /F`; else `child.kill('SIGKILL')`; resolves after exit)
  - `endpointUser(): string` (= `process.env.BC_ENDPOINT_USER ?? 'bcmcp_endpoint'`)

- [ ] **Step 1: Write the failing unit test** `tests/unit/spawn-server-helpers.test.ts`:
  - `REPO_ROOT` contains `package.json` whose `name` is `business-central-mcp`.
  - `freePort()` returns two values > 0 that a `net.createServer().listen(port)` accepts.
  - `killTree` on `spawnNode(['-e', 'setInterval(()=>{},1000)'], process.env)` resolves and the child's `exitCode !== null || signalCode !== null`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/spawn-server-helpers.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `spawn-server.ts`** with the interfaces above.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Rewrite `mcp-endpoint.test.ts` setup**: `PORT = await freePort()` in `beforeAll`; `spawnNode(['node_modules/tsx/dist/cli.mjs', 'src/server.ts'], { ...process.env, PORT: String(port), BC_USERNAME: endpointUser() })`; `afterAll` awaits `killTree`. The `readdirSync('src/operations')` uses `join(REPO_ROOT, 'src/operations')`. In `opens Customer List`, when `result.result.isError` is true, `console.error(result.result.content[0].text)` before the assertions.
- [ ] **Step 6: `connection.test.ts`**: pass `username: endpointUser()` to `NTLMAuthProvider` instead of `appConfig.bc.username`.
- [ ] **Step 7: Provisioning**: `$Users = @('sshadows', 'bcmcp_test1', 'bcmcp_test2', 'bcmcp_endpoint', 'bcmcp_sessionend')`. Run `pwsh ./scripts/provision-test-users.ps1` (Cronus28 running). Expected: `[create]` for the two new users, then both listed.
- [ ] **Step 8: Run** `npx vitest run --config vitest.integration.config.ts tests/integration/mcp-endpoint.test.ts tests/integration/connection.test.ts`. Expected: 4 passed. Then `netstat -ano | grep LISTEN` shows no node listener left on the port the run printed.
- [ ] **Step 9: CLAUDE.md**: replace the "Stale Server Process" section (port 3456, manual taskkill) with one line saying the test picks a free port and kills the process tree; replace the "Residual risk" paragraph with the two dedicated users.
- [ ] **Step 10: Typecheck and commit**

```bash
npm run typecheck
git add tests/integration/helpers/spawn-server.ts tests/unit/spawn-server-helpers.test.ts tests/integration/mcp-endpoint.test.ts tests/integration/connection.test.ts scripts/provision-test-users.ps1 CLAUDE.md
git commit -m "test: endpoint test spawns from its own checkout on a free port, as bcmcp_endpoint"
```

### Task 2: Client-visible codes in multi-row-selection

**Files:**
- Modify: `tests/integration/multi-row-selection.test.ts:53,140,169,285`

**Interfaces:** none.

- [ ] **Step 1:** Replace the three `toBeInstanceOf` assertions with `expect(result.error.code).toBe(...)`: line 140 `'MULTI_ROW_ACTION_UNAVAILABLE'` (keep the `selectionCount` check through a cast), line 169 `'INPUT_VALIDATION_ERROR'`, line 285 `'INVALID_BOOKMARK'`. Keep MRS2's generation check. Drop unused imports from line 53.
- [ ] **Step 2: Run** `npx vitest run --config vitest.integration.config.ts tests/integration/multi-row-selection.test.ts`. Expected: all pass (MRS2 now passes on master with #74 merged).
- [ ] **Step 3: Typecheck and commit**

```bash
npm run typecheck
git add tests/integration/multi-row-selection.test.ts
git commit -m "test: assert error codes, not classes, in multi-row-selection"
```

### Task 3: Shared lazy tool wrapper

**Files:**
- Create: `src/mcp/lazy-tools.ts`
- Create: `tests/unit/lazy-tools.test.ts`
- Modify: `tests/helpers/fake-bc-socket.ts` (add `error`)
- Modify: `src/server.ts:127,194-206`, `src/stdio-server.ts:170-194`

**Interfaces:**
- Produces:
  - `createLazyTools(staticTools: ToolDefinition[], deps: { ensureTools: () => Promise<ToolDefinition[]>; sessionManager: SessionManager }): ToolDefinition[]`: session-independent tools run their own `execute`; others `await deps.ensureTools()`, find by name (missing: `throw new Error('Tool not found after session init: <name>')`), run, return `deps.sessionManager.recoverAfterFatal(result)`.
  - `createGate(ledger: OperationLedger, logger: Logger, repo: PageContextRepository, sessionManager: SessionManager): IdempotencyGate` (passes `createTargetDescriber(repo, () => sessionManager.currentSession?.companyName)` and `wireSendCount`).
  - `FakeBCServer.error(id: string, error: unknown): void` sends `{ jsonrpc: '2.0', id, error }`.

- [ ] **Step 1: Write the failing test** `tests/unit/lazy-tools.test.ts`. Harness: `SessionManager` subclass with `delay` returning at once (as in `session-manager.test.ts`); factory `{ create: async () => ok(newFakeSession()) } as never`, where each fake session is a `BCSession` over `createFakeBCSocket(script)` marked initialized with `Object.assign` (as in `commit-then-drop.test.ts`); a real `PageContextRepository`. Tool fixtures: `free` (`sessionIndependent: true`, returns `'free'`) and `inv` whose `execute` calls `session.invoke(...)` on the current session and returns the `Result`. Tests:
  - `runs a session-independent tool without creating a session`: `factory.create` not called.
  - `creates the session once for two calls`: `factory.create` called once.
  - `turns InvalidSessionException into SessionLostError and recovers`: script answers `server.error(req.id, { code: 1, errorType: 'Microsoft.Dynamics.Framework.UI.InvalidSessionException', message: 'An error has occurred' })`; repo has `pc:22` before; call rejects with `SessionLostError` whose `impactedPageContextIds` equals `['pc:22']`; the next call runs on a second session (`factory.create` called twice).
  - `passes a PROTOCOL_ERROR on a live session through`: script answers `server.error(req.id, { code: 1, errorType: 'SomeOtherException', message: 'x' })`; call resolves with `{ ok: false, error: { code: 'PROTOCOL_ERROR' } }` and `factory.create` called once.
- [ ] **Step 2: Run** `npx vitest run tests/unit/lazy-tools.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Add `error` to the fake socket, implement `lazy-tools.ts`**, then replace both inline wrappers and both gate constructions with `createLazyTools` / `createGate`.
- [ ] **Step 4: Run** `npx vitest run tests/unit/lazy-tools.test.ts`, then `npx vitest run`. Expected: PASS, whole unit suite green.
- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck
git add src/mcp/lazy-tools.ts tests/unit/lazy-tools.test.ts tests/helpers/fake-bc-socket.ts src/server.ts src/stdio-server.ts
git commit -m "refactor: one lazy tool wrapper for stdio and HTTP, unit-tested over a real socket"
```

### Task 4: Session-end integration test

**Files:**
- Create: `tests/integration/session-end.test.ts`

**Interfaces:**
- Consumes: `REPO_ROOT`, `killTree` from Task 1 (spawning goes through the SDK's `StdioClientTransport` with `command: process.execPath`, `args: ['node_modules/tsx/dist/cli.mjs', 'src/stdio-server.ts']`, `cwd: REPO_ROOT`, env `BC_USERNAME: 'bcmcp_sessionend'`, `BC_PASSWORD: '1234'`, `STATE_DIR` a fresh temp dir).

- [ ] **Step 1: Write the test.** Skip probe at module level: `BC_CONTAINER` set AND `pwsh -NoProfile -Command "Import-Module bccontainerhelper -DisableNameChecking"` exits 0; `describe.skipIf(!ready)`. Kill helper runs `pwsh -NoProfile -Command` with: `Import-Module bccontainerhelper -DisableNameChecking; Invoke-ScriptInBcContainer -containerName $env:BC_CONTAINER -scriptblock { Get-NAVServerSession -ServerInstance BC | Where-Object { $_.UserID -like '*BCMCP_SESSIONEND' -and $_.SessionID -ge 0 } | ForEach-Object { Remove-NAVServerSession -ServerInstance BC -Tenant default -SessionId $_.SessionID -Force } }` and asserts at least one session was removed (print the count). Test `answers SESSION_LOST on the first call after BC ends the session`:
  - `bc_open_page { pageId: '22' }` succeeds; keep `pageContextId`.
  - kill sessions.
  - `bc_execute_action { pageContextId, action: 'Refresh' }` returns `isError`; parsed body `error` matches `{ code: 'SESSION_LOST', retryable: true }`, `error.details.reconnectFailed === false`, `error.details.impactedPageContextIds` contains `pageContextId`.
  - `bc_open_page { pageId: '22' }` succeeds.
  - On any `isError` not expected, print the body first.
- [ ] **Step 2: Run** `BC_CONTAINER=Cronus28 npx vitest run --config vitest.integration.config.ts tests/integration/session-end.test.ts`. Expected: PASS. Then prove it can fail: drop the `recoverAfterFatal` call in `createLazyTools` locally and rerun. Expected: FAIL with `PROTOCOL_ERROR`. Restore the call.
- [ ] **Step 3: Run without `BC_CONTAINER`.** Expected: 1 skipped.
- [ ] **Step 4: CLAUDE.md** Testing Strategy: one paragraph on `session-end.test.ts`, its user and `BC_CONTAINER`.
- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck
git add tests/integration/session-end.test.ts CLAUDE.md
git commit -m "test: end a BC session server side and check the client sees SESSION_LOST"
```

### Task 5: `verify-pr` script

**Files:**
- Create: `scripts/verify-pr-lib.ts` (pure logic)
- Create: `scripts/verify-pr.ts` (orchestration)
- Create: `tests/unit/verify-pr-lib.test.ts`
- Create: `CONTRIBUTING.md`
- Modify: `package.json` (`"verify-pr": "tsx scripts/verify-pr.ts"`), `.gitignore` (`.verify/`), `CLAUDE.md` (Testing Strategy: verify-pr flow, merge gate, Cronus28 not shared during a run)

**Interfaces:**
- Produces (in `verify-pr-lib.ts`):
  - `type StepResult = { name: 'typecheck' | 'unit' | 'integration' | 'probe'; ok: boolean; summary: string }`
  - `summarizeVitestJson(json: unknown): { passed: number; failed: number; skipped: number; failedNames: string[]; sessionEnd: 'passed' | 'failed' | 'skipped' | 'missing' }` (vitest JSON reporter: `numPassedTests`, `numFailedTests`, `numPendingTests`, `testResults[].assertionResults[]` with `status` and `fullName`; session-end = the assertion results of the file ending `session-end.test.ts`)
  - `decideStatus(steps: StepResult[], sessionEnd: string): { state: 'success' | 'failure'; description: string }` (success only when every step ok AND `sessionEnd === 'passed'`; description at most 140 chars, cut with `…`)
  - `parseArgs(argv: string[]): { pr: number; probe?: string; merge: boolean; keep: boolean }` (throws on a missing or non-numeric PR)

- [ ] **Step 1: Write the failing tests** `tests/unit/verify-pr-lib.test.ts`:
  - `summarizeVitestJson` on a fixture with 2 passed, 1 failed (`multi-row-selection MRS2`), 1 skipped, session-end passed → counts, `failedNames: ['multi-row-selection MRS2']`, `sessionEnd: 'passed'`.
  - session-end `pending` → `'skipped'`; file absent → `'missing'`.
  - `decideStatus` all ok + `'passed'` → `success`, description `typecheck ok, unit 1501, integration 167 passed / 10 skipped` from the step summaries.
  - all ok + `'skipped'` → `failure`, description mentions `session-end skipped`.
  - one failed step → `failure`; a 300-char summary → description length 140.
  - `parseArgs(['74', '--merge'])` → `{ pr: 74, merge: true, keep: false }`; `parseArgs([])` throws.
- [ ] **Step 2: Run** `npx vitest run tests/unit/verify-pr-lib.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `verify-pr-lib.ts`.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Implement `verify-pr.ts`** following spec Part 1 steps 1 to 9 in order, using `execFileSync`/`spawnSync` (no shell strings built from PR data). Calls: `gh pr view <N> --json headRefOid,baseRefName,maintainerCanModify`; `git fetch origin master pull/<N>/head`; `git merge-base --is-ancestor origin/master <sha>` (refuse before posting anything); `gh api repos/{owner}/{repo}/statuses/<sha> -f state=… -f context="verify (Cronus28)" -f description=…`; worktree at `../bc-mcp-verify-<N>`; lockfile compare by content; container: `docker inspect -f {{.State.Health.Status}} Cronus28`, `docker start`, poll `healthy` (timeout 10 min), then poll `GET http://cronus28/BC/SignIn?tenant=default` for 200 (timeout 5 min); env from the main checkout's `.env` via `dotenv.parse` plus Cronus28 defaults and `BC_CONTAINER=Cronus28`; logs in `<main>/.verify/pr-<N>/<sha7>/`; junction removed with `fs.rmdirSync` (non-recursive) before `git worktree remove --force` (the worktree only holds build output at that point). `--merge` runs `gh pr merge <N> --squash --match-head-commit <sha>` only on `success`. Exit code 0 only on `success`.
- [ ] **Step 6: Dry run on a real PR head** (the next open PR, or a throwaway PR from a branch of your own): `npm run verify-pr <N> --keep`. Expected: pending then final status visible in `gh api repos/{owner}/{repo}/commits/<sha>/status`, summary printed, logs present. Then run without `--keep` and check `git worktree list` no longer shows the verify worktree and the main `node_modules` is intact.
- [ ] **Step 7: Docs**: `CONTRIBUTING.md` (CI runs unit tests; the maintainer runs `verify-pr` against live BC before merge; say in the PR whether you ran the integration suite), CLAUDE.md Testing Strategy section.
- [ ] **Step 8: Typecheck and commit**

```bash
npm run typecheck
git add scripts/verify-pr-lib.ts scripts/verify-pr.ts tests/unit/verify-pr-lib.test.ts CONTRIBUTING.md package.json .gitignore CLAUDE.md
git commit -m "feat: verify-pr runs a PR head against Cronus28 and posts verify (Cronus28)"
```

### Task 6: Branch protection and fork policy (maintainer confirms first)

Outward-facing and changes repo settings: run only after the maintainer says go, and only after Task 5 produced a green status on a real head.

**Files:** none (GitHub settings). Record the exact payload in the CLAUDE.md verify-pr paragraph.

- [ ] **Step 1:** Read the current CI job names: `gh api repos/{owner}/{repo}/commits/master/check-runs --jq '.check_runs[].name'`. Expected: three `test (…)` names.
- [ ] **Step 2:** `gh api -X PUT repos/{owner}/{repo}/branches/master/protection --input <payload.json>` with `required_status_checks: { strict: true, checks: [<three test jobs with app_id 15368>, { context: 'verify (Cronus28)', app_id: -1 }] }`, `enforce_admins: false`, `required_pull_request_reviews: null`, `restrictions: null`. Expected: 200, and `gh api repos/{owner}/{repo}/branches/master/protection` echoes it.
- [ ] **Step 3:** Fork policy: `gh api -X PUT repos/{owner}/{repo}/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors`. Expected: 204.
- [ ] **Step 4:** Check a direct push still works: the next release commit pushes without a bypass prompt error (admin bypass). Note the result in the ledger.
