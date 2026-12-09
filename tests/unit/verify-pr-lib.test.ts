import { describe, it, expect } from 'vitest';
import { summarizeVitestJson, decideStatus, parseArgs, buildEnv, type StepResult } from '../../scripts/verify-pr-lib.js';

const a = (status: string, fullName: string) => ({ status, fullName });
const fixture = (sessionStatus?: string) => ({
  numPassedTests: 3,
  numFailedTests: 1,
  numPendingTests: 1,
  testResults: [
    {
      name: 'U:/x/tests/integration/multi-row-selection.test.ts',
      assertionResults: [a('passed', 'mrs MRS1'), a('failed', 'multi-row-selection MRS2'), a('pending', 'mrs MRS3')],
    },
    ...(sessionStatus
      ? [{ name: 'U:\\x\\tests\\integration\\session-end.test.ts', assertionResults: [a(sessionStatus, 'session-end ends')] }]
      : []),
    { name: 'U:/x/tests/integration/other.test.ts', assertionResults: [a('passed', 'o 1')] },
  ],
});

describe('summarizeVitestJson', () => {
  it('counts and names failures', () => {
    const s = summarizeVitestJson(fixture('passed'));
    expect(s).toEqual({ passed: 3, failed: 1, skipped: 1, failedNames: ['multi-row-selection MRS2'], sessionEnd: 'passed' });
  });
  it('maps pending session-end to skipped', () => {
    expect(summarizeVitestJson(fixture('pending')).sessionEnd).toBe('skipped');
  });
  it('maps failed session-end to failed', () => {
    expect(summarizeVitestJson(fixture('failed')).sessionEnd).toBe('failed');
  });
  it('reports missing when the file is absent', () => {
    expect(summarizeVitestJson(fixture()).sessionEnd).toBe('missing');
  });
});

const ok = (name: StepResult['name'], summary: string): StepResult => ({ name, ok: true, summary });
const steps = [ok('typecheck', 'typecheck ok'), ok('unit', 'unit 1501'), ok('integration', 'integration 167 passed / 10 skipped')];

describe('decideStatus', () => {
  it('succeeds when all ok and session-end passed', () => {
    expect(decideStatus(steps, 'passed')).toEqual({
      state: 'success',
      description: 'typecheck ok, unit 1501, integration 167 passed / 10 skipped',
    });
  });
  it('fails when session-end skipped', () => {
    const d = decideStatus(steps, 'skipped');
    expect(d.state).toBe('failure');
    expect(d.description).toContain('session-end skipped');
  });
  it('fails when a step failed', () => {
    expect(decideStatus([...steps.slice(0, 2), { name: 'integration', ok: false, summary: 'integration: 1 failed' }], 'passed').state).toBe('failure');
  });
  it('caps the description at 140 chars', () => {
    const d = decideStatus([{ name: 'unit', ok: false, summary: 'x'.repeat(300) }], 'passed');
    expect(d.description).toHaveLength(140);
    expect(d.description.endsWith('…')).toBe(true);
  });
});

describe('buildEnv', () => {
  it('forces the Cronus28 target over shell and .env, keeps other values', () => {
    const env = buildEnv({ BC_BASE_URL: 'http://other/BC', BC_USERNAME: 'me' }, { BC_BASE_URL: 'http://prod/BC', BC_TENANT_ID: 'acme', FOO: 'x' });
    expect(env.BC_BASE_URL).toBe('http://cronus28/BC');
    expect(env.BC_TENANT_ID).toBe('default');
    expect(env.BC_CONTAINER).toBe('Cronus28');
    expect(env.BC_USERNAME).toBe('me');
    expect(env.FOO).toBe('x');
  });
  it('drops BC_MCP_TEST_URL so the native-MCP tests skip', () => {
    expect(buildEnv({ BC_MCP_TEST_URL: 'http://x/mcp' }, { BC_MCP_TEST_URL: 'http://y/mcp' }).BC_MCP_TEST_URL).toBeUndefined();
  });
  it('defaults user and password', () => {
    const env = buildEnv({}, {});
    expect(env.BC_USERNAME).toBe('sshadows');
    expect(env.BC_PASSWORD).toBe('1234');
  });
});

describe('parseArgs', () => {
  it('parses pr and flags', () => {
    expect(parseArgs(['74', '--merge'])).toEqual({ pr: 74, merge: true, keep: false });
  });
  it('parses probe', () => {
    expect(parseArgs(['5', '--probe', 'a.ts', '--keep'])).toEqual({ pr: 5, probe: 'a.ts', merge: false, keep: true });
  });
  it('throws on missing or bad PR', () => {
    expect(() => parseArgs([])).toThrow();
    expect(() => parseArgs(['abc'])).toThrow();
    expect(() => parseArgs(['0'])).toThrow();
    expect(() => parseArgs(['1x'])).toThrow();
  });
});
