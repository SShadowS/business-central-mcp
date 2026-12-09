# PR verification against live BC: design

Date: 2026-12-08. Status: reviewed (Fable, 2026-12-08; Astra and Neon reviews skipped: usage limit and a hung run), awaiting approval.

## Why

PR #74 went green on CI while the integration suite had a failing test (`multi-row-selection.test.ts:169`, MRS2, still expecting `ProtocolError` after the PR turned that check into `InputValidationError`). It was caught only because the maintainer ran the suite by hand. The bug #74 fixes (first call after BC ends the session answers `PROTOCOL_ERROR`, `retryable: false`) had never been covered by any test: no test ends a session server side, and the code that turns a tool result into what the client sees lives in `main()` of both server entry points, which no unit test reaches.

While reviewing, a harness bug turned up: `tests/integration/mcp-endpoint.test.ts:17` spawns the HTTP server with `cwd: 'U:/git/bc-mcp'` hard-coded. Every integration run from a PR worktree (#70, #71, #74) tested master's server code there, not the PR's.

The goal: a PR cannot be merged through GitHub until its exact head commit, containing current `master`, has passed typecheck, unit and the integration suite against live BC, and the session-end path plus the tool wrapper have real coverage.

## Goals

1. A maintainer-run command verifies a PR against Cronus28 and records the result on GitHub as a commit status on the PR head.
2. Merging into `master` requires that status, on a head that contains current `master`.
3. An integration test ends a BC session server side and checks what the client gets.
4. One tool wrapper shared by the stdio and HTTP servers, unit-tested through the real `BCWebSocket`.
5. The integration harness tests the checkout it runs in, asserts client-visible codes, and stops colliding on the `sshadows` login.

## Non-goals

- No CI runner of any kind (hosted or self-hosted) talking to BC.
- No automatic trigger: verification runs only when the maintainer starts it.
- One BC version only (Cronus28, BC 28.3). Other versions stay manual.
- No destructive tier in `verify-pr` (it needs the maintainer's explicit permission per run).

## Anti-goals

- Fork code never runs on the maintainer's machine unless the maintainer started it, after reading the diff.
- No auto-retry of failed tests. A flake must be fixed, not hidden; the summary names every failure.
- The maintainer's own direct pushes to `master` (local merges, release commits, tags) must keep working.

## Constraints

- Public repo, solo maintainer, Windows host (Git Bash + PowerShell 7), BC containers via BcContainerHelper 6.1.21, Docker.
- The integration suite runs serially (`fileParallelism: false`, `isolate: false`), takes about 8 minutes, and uses the `IntegrationSessionPool` users `sshadows`, `bcmcp_test1`, `bcmcp_test2`.
- The maintainer's CC Safety Net hook blocks `git branch -D`, `git stash drop`, `rm -rf` outside cwd and `git checkout --`. The script must not need them.
- PR #74 (`SessionManager.recoverAfterFatal`, wired in both servers and the REST routes) is merged before this work starts; part 4 builds on it.

## Approaches considered

| | How | Trade-off |
|---|---|---|
| A. Self-hosted GitHub runner on the dev host | `pull_request` job runs the integration suite against Cronus28 | Automatic, but runs PR code (including a changed workflow file) on the maintainer's machine; with the current fork policy (`first_time_contributors`) a returning contributor's PR would run without a click. GitHub advises against self-hosted runners on public repos. |
| **B. Local `verify-pr` + commit status (chosen)** | Maintainer runs `npm run verify-pr <N>`, which posts `verify (Cronus28)` on the head SHA; branch protection requires it | Nothing runs unless the maintainer starts it; the status is the merge gate. Costs one command per PR head. |
| C. Disposable VM/container runner | Like A, isolated | Isolation of a Windows BC stack is heavy and still leaves BC credentials reachable. |

The maintainer chose B.

## Design

### 1. `scripts/verify-pr.ts` (`npm run verify-pr <N> [--probe <file>]`)

TypeScript run with `tsx`, from the main checkout (master's copy of the script, never the PR's).

1. `gh pr view <N> --json headRefOid,baseRefName,maintainerCanModify` to get the head SHA. Refuse a PR whose base is not `master`. Refuse a head that does not contain `origin/master` (strict mode would reject its green anyway, and the combination with master is what needs testing): print "ask the author to rebase", or "Update branch" on GitHub when `maintainerCanModify` is true. *(my call)*
2. Post status `pending` with context `verify (Cronus28)` on that SHA (`gh api repos/{owner}/{repo}/statuses/{sha}`).
3. `git fetch origin pull/<N>/head`, then `git worktree add --detach ../bc-mcp-verify-<N> <sha>` (no branch, so nothing needs `branch -D`). An existing worktree at that path is removed first (see step 8).
4. Dependencies: if the PR's `package-lock.json` equals master's, link `node_modules` to the main checkout's with `fs.symlinkSync(target, path, 'junction')`; otherwise `npm ci --ignore-scripts` in the worktree, so a changed lockfile cannot run install scripts on the host with BC credentials in the environment *(my call; if a dependency then fails to work, the run fails loudly rather than falling back)*. A changed lockfile is printed in the summary as something to read.
5. Ensure the BC container is up: `docker inspect` health; if stopped, `docker start` and wait for `healthy`, then wait until the tenant answers (a fresh start answers `NavTenantNotAccessibleException` for a while after `healthy`; poll the web client sign-in page). Remember whether this run started it.
6. Run, each with output to `.verify/pr-<N>/<sha7>/<step>.txt` in the MAIN checkout (git-ignored there; the worktree is deleted at cleanup and its `.gitignore` is the PR's) *(my call)*:
   - `npm run typecheck`
   - `npx vitest run`
   - `npx vitest run --config vitest.integration.config.ts --reporter=default --reporter=json --outputFile=<log dir>/integration.json`
   - with `--probe <file>`: `npx tsx <file>` from the worktree (exit code decides).
   Env: the main checkout's `.env` is loaded and passed through (the worktree has none, and tests call `dotenvConfig()` from cwd), then `BC_BASE_URL`, `BC_USERNAME`, `BC_PASSWORD`, `BC_TENANT_ID` and `BC_CONTAINER` default to the Cronus28 values in CLAUDE.md where unset *(my call)*.
   A step failing does not skip the later ones (the summary should show everything).
7. Post the final status: `success` only if every step passed AND the integration JSON shows the session-end test ran and passed (a skip there is a failure: it is the test this design exists for, and the PR controls `vitest.integration.config.ts`) *(my call)*. Description is the counts, e.g. `typecheck ok, unit 1501, integration 167 passed / 10 skipped` or `integration: 1 failed (multi-row-selection MRS2)` (GitHub caps the description at 140 chars). Print the full summary and the log folder.
8. With `--merge` and a `success` status: `gh pr merge <N> --squash --match-head-commit <sha>`, so only the verified head can land (a push during the run makes the merge fail). This is the normal way the maintainer merges a contributor PR (decided 2026-12-08, option A below).
9. Clean up: delete the `node_modules` junction with a non-recursive directory delete (never follow it), then `git worktree remove`. Stop the container only if step 5 started it. `--keep` skips cleanup for debugging.

A new push to the PR changes the head SHA, so the old status no longer counts and the PR must be verified again.

Do not use your own MCP server or run tests against Cronus28 while a verify run is going: they share the `sshadows` pool slot and BC holds a poisoned slot for about 15 s (seen 2026-12-08). Documented, not enforced *(my call)*.

### 2. Branch protection on `master`

Set with `gh api -X PUT repos/{owner}/{repo}/branches/master/protection`:
- required status checks as `checks[]`: the three `test (…)` jobs pinned to the GitHub Actions app, and `verify (Cronus28)` with `app_id: -1` (any source), since a script-posted commit status never matches a check pinned to an app *(my call)*;
- `strict: true` (the PR head must contain current `master`), so the verified code is the code that gets squashed in. This is the case #70 + #71 hit: each was tested alone, the combination was not;
- `enforce_admins: false`, so the maintainer can still push release commits, tags and hotfixes directly. This makes the gate binding for the GitHub merge button and advisory for the maintainer (local merge + push, or the admin bypass, skip it). Decided by the maintainer on 2026-12-08: option A, "gate for PRs, trust for the maintainer", with `verify-pr --merge` as the normal merge path. Option B (`enforce_admins: true`, every change through a verified PR, release flow reworked) was rejected;
- no required reviews (solo maintainer).
Also set the fork PR approval policy to `all_external_contributors`, so even hosted CI waits for a click on outside PRs.

### 3. Session-end integration test (`tests/integration/session-end.test.ts`)

- Spawns the real stdio server from the test's own repo root (derived from `import.meta.url`, not a fixed path) and talks to it with the MCP SDK client, like `scripts/record-flow.ts`.
- Runs as a dedicated BC user `bcmcp_sessionend` (added to `scripts/provision-test-users.ps1`), so ending "its" session can never hit a pool user's session.
- Steps: `bc_open_page` 22; end the user's sessions with `Remove-NAVServerSession` via `Invoke-ScriptInBcContainer` (filter `UserID` = that user and `SessionID -ge 0`; on BC 28.3 the /csh session lists as ClientType `Background`, and negative ids are internal); then `bc_execute_action Refresh` on the old page (a call that reaches BC: `bc_read_data` answers from cache in ms) must answer `SESSION_LOST` with `retryable: true`, `reconnectFailed: false` and the old pageContextId in `impactedPageContextIds`; then `bc_open_page` 22 again must succeed.
- Skipped (`describe.skipIf`) unless `BC_CONTAINER` is set and BcContainerHelper imports. `verify-pr` always sets `BC_CONTAINER`.
- Verified by hand on 2026-12-08 with a probe: master answers `PROTOCOL_ERROR` (`InvalidSessionException`) then `SESSION_LOST`; #74 answers `SESSION_LOST` on the first call.

### 4. Shared tool wrapper (`src/mcp/lazy-tools.ts`)

Today `server.ts:194` and `stdio-server.ts:170` each build the same lazy wrapper inline (session-independent tools run directly; others `ensureSession`, resolve by name, run; after #74, `recoverAfterFatal` on the result). They are equivalent today, but #74 had to change both, and nothing tests either.

- `createLazyTools(staticTools, { ensureTools: () => Promise<ToolDefinition[]>, sessionManager })` returns the wrapped definitions; both entry points call it. The REST `afterOp` hook from #74 keeps calling `sessionManager.recoverAfterFatal`.
- Gate construction stays where it is (HTTP shares one gate between MCP and REST; stdio has only MCP), but both build it with the same arguments; a shared `createGate(ledger, logger, repo, sessionManager)` (passing `wireSendCount` inside) removes the duplicate line.
- Unit test `tests/unit/lazy-tools.test.ts` with a real `SessionManager` over a `SessionFactory` whose sessions use `tests/helpers/fake-bc-socket.ts`:
  - a session-independent tool runs without creating a session;
  - a session tool creates the session once and runs;
  - the socket answers an Invoke with the JSON-RPC error `InvalidSessionException` (`fake-bc-socket.ts` has `reply`/`message`/`drop` only; add `error(id, error)` sending `{ id, error }`, which `bc-websocket.ts:345` rejects as a `ProtocolError`) (the live shape: `{"code":1,"errorType":"Microsoft.Dynamics.Framework.UI.InvalidSessionException","message":"An error has occurred"}`), so the call throws `SessionLostError` with the impacted ids, and the next call runs on a new session;
  - a `PROTOCOL_ERROR` from a live session passes through unchanged.

### 5. Harness fixes

- `mcp-endpoint.test.ts`: `cwd` from the test's own location. Grep `tests/` for other absolute repo paths (scripts under `scripts/` are out of scope).
- `mcp-endpoint.test.ts` stale server: it spawns with `shell: true` and kills with `SIGTERM`, which on Windows kills the shell and leaves the node server running (CLAUDE.md "Stale Server Process"); its `/health` poll then accepts that orphan on the next run, which would test the previous PR's server and block `git worktree remove`. Fix: spawn node directly (no shell) on a free port picked at runtime (`listen(0)` probe), and kill the process tree in `afterAll` (`taskkill /T /F` on Windows). The session-end test spawns the same way.
- `mcp-endpoint.test.ts` and `connection.test.ts` log in as a dedicated user `bcmcp_endpoint` (provisioned by the same script) instead of `sshadows`, closing the residual risk CLAUDE.md lists (a pool slot on `sshadows` colliding with these two). Seen live on 2026-12-08: one `mcp-endpoint` failure right after a probe used `sshadows`, then green 3 of 3 alone. The user is set only inside those two files and in the spawned server's env (`BC_USERNAME` from `BC_ENDPOINT_USER`, default `bcmcp_endpoint`); never in `process.env` of the vitest worker, which ten other files read through `loadConfig()`.
- Integration assertions on internal error classes (`toBeInstanceOf(ProtocolError | InvalidBookmarkError | MultiRowActionUnavailableError)`, all in `multi-row-selection.test.ts`) become assertions on `error.code` (the `BCError` code, e.g. `INPUT_VALIDATION_ERROR`; the envelope's renaming to `INVALID_ARGUMENT` is unit-tested in `error-envelope`, and the two tests that go through a real server, `mcp-endpoint` and session-end, assert the envelope code). MRS2 keeps its "no BC round trip" check (generation unchanged), now on `INPUT_VALIDATION_ERROR`.
- `mcp-endpoint.test.ts`: when a tool call returns `isError`, print the error body before asserting, so the next failure shows its cause.

### Docs

- CLAUDE.md, Testing Strategy: the verify-pr flow, the merge gate, the two new users, the session-end test and its env.
- A short `CONTRIBUTING.md`: CI runs unit tests; the maintainer runs `verify-pr` against live BC before merge; please say in the PR whether you ran the integration suite.

## Left to the builder

- Exact output format of the `verify-pr` summary and how counts are parsed from vitest output (vitest `--reporter=json` to a file is fine).
- Whether `verify-pr` reuses an existing healthy worktree for the same SHA.
- Timeouts for the container and tenant waits.
- Test names and fixture shapes in `lazy-tools.test.ts`.

## Order

1. Merge #74 (after its MRS2 fix).
2. Part 5 harness fixes and the two users (so verify runs are trustworthy).
3. Part 4 wrapper + unit tests.
4. Part 3 session-end test.
5. Part 1 `verify-pr`, first run on the next real PR (the script takes PR numbers only), before protection is on.
6. Part 2 branch protection and fork policy, last, once `verify-pr` has produced a green status.
