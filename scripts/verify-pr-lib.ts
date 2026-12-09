/** Pure logic for scripts/verify-pr.ts (unit-tested in tests/unit/verify-pr-lib.test.ts). */

export type StepResult = { name: 'typecheck' | 'unit' | 'integration' | 'probe'; ok: boolean; summary: string };
export type SessionEnd = 'passed' | 'failed' | 'skipped' | 'missing';

interface Assertion { status?: string; fullName?: string }
interface FileResult { name?: string; assertionResults?: Assertion[] }

export function summarizeVitestJson(json: unknown): {
  passed: number; failed: number; skipped: number; failedNames: string[]; sessionEnd: SessionEnd;
} {
  const j = (json ?? {}) as { numPassedTests?: number; numFailedTests?: number; numPendingTests?: number; numTodoTests?: number; testResults?: FileResult[] };
  const files = j.testResults ?? [];
  const failedNames: string[] = [];
  for (const f of files) {
    for (const a of f.assertionResults ?? []) if (a.status === 'failed') failedNames.push(a.fullName ?? '(unnamed)');
  }
  const seFile = files.find(f => /session-end\.test\.ts$/.test((f.name ?? '').replace(/\\/g, '/')));
  let sessionEnd: SessionEnd = 'missing';
  if (seFile) {
    const rs = seFile.assertionResults ?? [];
    if (rs.some(a => a.status === 'failed')) sessionEnd = 'failed';
    else if (rs.length > 0 && rs.every(a => a.status === 'passed')) sessionEnd = 'passed';
    else sessionEnd = 'skipped'; // pending/skipped/todo, or no assertions ran
  }
  return {
    passed: j.numPassedTests ?? 0,
    failed: j.numFailedTests ?? 0,
    skipped: j.numPendingTests ?? 0,
    failedNames,
    sessionEnd,
  };
}

const MAX_DESC = 140;

export function decideStatus(steps: StepResult[], sessionEnd: string): { state: 'success' | 'failure'; description: string } {
  const allOk = steps.every(s => s.ok);
  const state = allOk && sessionEnd === 'passed' ? 'success' : 'failure';
  const parts = steps.map(s => s.summary);
  if (allOk && sessionEnd !== 'passed') parts.push(`session-end ${sessionEnd}`);
  let description = parts.join(', ');
  if (description.length > MAX_DESC) description = description.slice(0, MAX_DESC - 1) + '…';
  return { state, description };
}

export const CRONUS28_URL = 'http://cronus28/BC';

/**
 * Env for the test steps. The run is labelled `verify (Cronus28)`, so the target server and tenant are
 * forced to Cronus28 whatever .env or the shell say; user and password only default (the .env may name another login).
 */
export function buildEnv(base: NodeJS.ProcessEnv, fromFile: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...fromFile };
  env.BC_USERNAME ??= 'sshadows';
  env.BC_PASSWORD ??= '1234';
  env.BC_BASE_URL = CRONUS28_URL;
  env.BC_TENANT_ID = 'default';
  env.BC_CONTAINER = 'Cronus28';
  // The data-query / api-actions tests must skip here, not hit whatever server .env names.
  delete env.BC_MCP_TEST_URL;
  return env;
}

export function parseArgs(argv: string[]): { pr: number; probe?: string; merge: boolean; keep: boolean } {
  let pr: number | undefined;
  let probe: string | undefined;
  let merge = false;
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--merge') merge = true;
    else if (a === '--keep') keep = true;
    else if (a === '--probe') {
      probe = argv[++i];
      if (!probe) throw new Error('--probe needs a file');
    } else if (/^[1-9]\d*$/.test(a)) {
      if (pr !== undefined) throw new Error('only one PR number allowed');
      pr = Number(a);
    } else throw new Error(`unexpected argument: ${a}`);
  }
  if (pr === undefined) throw new Error('usage: verify-pr <PR number> [--probe <file>] [--merge] [--keep]');
  return probe === undefined ? { pr, merge, keep } : { pr, probe, merge, keep };
}
