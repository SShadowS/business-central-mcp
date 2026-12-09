/**
 * npm run verify-pr <N> [--probe <file>] [--merge] [--keep]
 *
 * Runs a PR head (merged state must contain origin/master) against live BC (Cronus28) and posts the
 * commit status `verify (Cronus28)`. Maintainer-run only; see docs/superpowers/specs/2026-12-08-pr-verification-design.md.
 * Run from the main checkout: this is master's copy of the script, never the PR's.
 * PR data reaches child processes as argv only (no shell strings).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { parseArgs, summarizeVitestJson, decideStatus, type StepResult } from './verify-pr-lib.js';

const CONTEXT = 'verify (Cronus28)';
const CONTAINER = 'Cronus28';
const SIGN_IN_URL = 'http://cronus28/BC/SignIn?tenant=default';
const HEALTHY_TIMEOUT_MS = 10 * 60_000;
const TENANT_TIMEOUT_MS = 5 * 60_000;

const run = (cmd: string, args: string[], opts: { cwd?: string } = {}): string =>
  execFileSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const main = path.resolve(run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']), '..');

function postStatus(sha: string, state: 'pending' | 'success' | 'failure', description: string): void {
  run('gh', ['api', 'repos/{owner}/{repo}/statuses/' + sha, '-f', `state=${state}`, '-f', `context=${CONTEXT}`, '-f', `description=${description.slice(0, 140)}`], { cwd: main });
}

function removeWorktree(wt: string): void {
  const nm = path.join(wt, 'node_modules');
  try {
    if (fs.lstatSync(nm).isSymbolicLink()) {
      // Never follow the junction: remove the link itself (non-recursive).
      if (process.platform === 'win32') fs.rmdirSync(nm); else fs.unlinkSync(nm);
    }
  } catch { /* no node_modules */ }
  if (fs.existsSync(wt)) run('git', ['worktree', 'remove', '--force', wt], { cwd: main });
  run('git', ['worktree', 'prune'], { cwd: main });
}

/** node + npm-cli.js directly: spawning npm.cmd without a shell fails on current Node for Windows. */
function npmCmd(): { cmd: string; pre: string[] } {
  if (process.platform === 'win32') {
    return { cmd: process.execPath, pre: [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')] };
  }
  return { cmd: 'npm', pre: [] };
}

function runStep(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, logFile: string): number {
  const fd = fs.openSync(logFile, 'w');
  try {
    return spawnSync(cmd, args, { cwd, env, stdio: ['ignore', fd, fd] }).status ?? 1;
  } finally {
    fs.closeSync(fd);
  }
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

async function ensureContainer(): Promise<boolean> {
  const info = run('docker', ['inspect', '-f', '{{.State.Running}} {{.State.Health.Status}}', CONTAINER]).split(' ');
  let startedByMe = false;
  if (info[0] !== 'true') {
    console.log(`Starting ${CONTAINER}...`);
    run('docker', ['start', CONTAINER]);
    startedByMe = true;
  }
  let deadline = Date.now() + HEALTHY_TIMEOUT_MS;
  while (run('docker', ['inspect', '-f', '{{.State.Health.Status}}', CONTAINER]) !== 'healthy') {
    if (Date.now() > deadline) throw new Error(`${CONTAINER} not healthy after 10 min`);
    await sleep(5000);
  }
  // A fresh start answers NavTenantNotAccessibleException for a while after healthy.
  deadline = Date.now() + TENANT_TIMEOUT_MS;
  for (;;) {
    try {
      if ((await fetch(SIGN_IN_URL)).status === 200) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('tenant did not answer the sign-in page within 5 min');
    await sleep(5000);
  }
  return startedByMe;
}

async function verify(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const pr = String(args.pr);

  // 1. head sha, base, ancestry. Nothing is posted until these pass.
  const view = JSON.parse(run('gh', ['pr', 'view', pr, '--json', 'headRefOid,baseRefName,maintainerCanModify'], { cwd: main })) as
    { headRefOid: string; baseRefName: string; maintainerCanModify: boolean };
  const sha = view.headRefOid;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unexpected head sha: ${sha}`);
  if (view.baseRefName !== 'master') throw new Error(`PR base is ${view.baseRefName}, not master`);
  run('git', ['fetch', 'origin', 'master', `pull/${pr}/head`], { cwd: main });
  if (spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: main }).status !== 0) {
    throw new Error('head sha not in the fetched pull ref (the PR was pushed during the fetch); run again');
  }
  if (spawnSync('git', ['merge-base', '--is-ancestor', 'origin/master', sha], { cwd: main }).status !== 0) {
    console.error(view.maintainerCanModify
      ? 'PR head does not contain origin/master. Use "Update branch" on GitHub, then run verify-pr again.'
      : 'PR head does not contain origin/master. Ask the author to rebase, then run verify-pr again.');
    return 2;
  }

  // 2. pending
  postStatus(sha, 'pending', 'verification running');

  const sha7 = sha.slice(0, 7);
  const logDir = path.join(main, '.verify', `pr-${pr}`, sha7);
  fs.mkdirSync(logDir, { recursive: true });
  const wt = path.resolve(main, '..', `bc-mcp-verify-${pr}`);
  let startedContainer = false;
  let state: 'success' | 'failure' = 'failure';
  let description = 'verify aborted';
  let exit = 1;
  try {
    // 3. worktree (detached, no branch). A leftover one is removed first.
    removeWorktree(wt);
    run('git', ['worktree', 'add', '--detach', wt, sha], { cwd: main });

    // 4. dependencies
    const masterLock = run('git', ['show', 'origin/master:package-lock.json'], { cwd: main });
    const lockChanged = fs.readFileSync(path.join(wt, 'package-lock.json'), 'utf8') !== masterLock;
    const npm = npmCmd();
    if (lockChanged) {
      console.log('package-lock.json differs from master: npm ci --ignore-scripts (read the lockfile diff!)');
      if (runStep(npm.cmd, [...npm.pre, 'ci', '--ignore-scripts'], wt, process.env, path.join(logDir, 'npm-ci.txt')) !== 0) {
        throw new Error('npm ci failed, see npm-ci.txt');
      }
    } else {
      fs.symlinkSync(path.join(main, 'node_modules'), path.join(wt, 'node_modules'), 'junction');
    }

    // 5. container
    startedContainer = await ensureContainer();

    // 6. steps
    const envFile = path.join(main, '.env');
    const fromFile = fs.existsSync(envFile) ? parseDotenv(fs.readFileSync(envFile)) : {};
    const env: NodeJS.ProcessEnv = { ...process.env, ...fromFile };
    const defaults: Record<string, string> = {
      BC_BASE_URL: 'http://cronus28/BC', BC_USERNAME: 'sshadows', BC_PASSWORD: '1234', BC_TENANT_ID: 'default',
    };
    for (const [k, v] of Object.entries(defaults)) env[k] ??= v;
    env.BC_CONTAINER = CONTAINER;

    const node = process.execPath;
    const vitest = path.join(wt, 'node_modules', 'vitest', 'vitest.mjs');
    const steps: StepResult[] = [];

    const tcOk = runStep(npm.cmd, [...npm.pre, 'run', 'typecheck'], wt, env, path.join(logDir, 'typecheck.txt')) === 0;
    steps.push({ name: 'typecheck', ok: tcOk, summary: tcOk ? 'typecheck ok' : 'typecheck failed' });

    const unitJson = path.join(logDir, 'unit.json');
    fs.rmSync(unitJson, { force: true });
    const unitCode = runStep(node, [vitest, 'run', '--reporter=json', `--outputFile=${unitJson}`], wt, env, path.join(logDir, 'unit.txt'));
    const unit = summarizeVitestJson(readJson(unitJson));
    steps.push({
      name: 'unit',
      ok: unitCode === 0 && unit.failed === 0,
      summary: unit.failed > 0 ? `unit: ${unit.failed} failed (${unit.failedNames.join(', ')})` : unitCode !== 0 ? 'unit failed' : `unit ${unit.passed}`,
    });

    const intJson = path.join(logDir, 'integration.json');
    fs.rmSync(intJson, { force: true });
    const intCode = runStep(node, [vitest, 'run', '--config', 'vitest.integration.config.ts', '--reporter=default', '--reporter=json', `--outputFile=${intJson}`],
      wt, env, path.join(logDir, 'integration.txt'));
    const integ = summarizeVitestJson(readJson(intJson));
    steps.push({
      name: 'integration',
      ok: intCode === 0 && integ.failed === 0,
      summary: integ.failed > 0 ? `integration: ${integ.failed} failed (${integ.failedNames.join(', ')})`
        : intCode !== 0 ? 'integration failed'
        : `integration ${integ.passed} passed / ${integ.skipped} skipped`,
    });

    if (args.probe) {
      const probeOk = runStep(node, [path.join(wt, 'node_modules', 'tsx', 'dist', 'cli.mjs'), args.probe], wt, env, path.join(logDir, 'probe.txt')) === 0;
      steps.push({ name: 'probe', ok: probeOk, summary: probeOk ? 'probe ok' : 'probe failed' });
    }

    // 7. final status
    const decided = decideStatus(steps, integ.sessionEnd);
    state = decided.state;
    description = decided.description;
    exit = state === 'success' ? 0 : 1;
    postStatus(sha, state, description);
    console.log(`\n${state.toUpperCase()}: ${description}`);
    for (const s of steps) console.log(`  ${s.ok ? 'ok  ' : 'FAIL'} ${s.summary}`);
    console.log(`  session-end: ${integ.sessionEnd}`);
    if (lockChanged) console.log('  NOTE: package-lock.json changed in this PR; read the diff.');
    console.log(`  logs: ${logDir}`);

    // 8. merge only the verified head
    if (args.merge && state === 'success') {
      run('gh', ['pr', 'merge', pr, '--squash', '--match-head-commit', sha], { cwd: main });
      console.log(`Merged PR #${pr}.`);
    }
  } catch (e) {
    description = `verify aborted: ${(e as Error).message}`.split('\n')[0] ?? 'verify aborted';
    console.error(description);
    try { postStatus(sha, 'failure', description); } catch (pe) { console.error(`could not post failure status: ${(pe as Error).message}`); }
  } finally {
    // 9. cleanup
    if (args.keep) {
      console.log(`--keep: worktree left at ${wt}${startedContainer ? ` (and ${CONTAINER}, which this run started)` : ''}`);
    } else {
      try { removeWorktree(wt); } catch (ce) { console.error(`worktree cleanup failed: ${(ce as Error).message}`); }
      if (startedContainer) {
        try { run('docker', ['stop', CONTAINER]); } catch (se) { console.error(`docker stop failed: ${(se as Error).message}`); }
      }
    }
  }
  return exit;
}

verify().then(code => { process.exitCode = code; }, e => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
