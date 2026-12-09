import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config as dotenvConfig } from 'dotenv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { REPO_ROOT } from './helpers/spawn-server.js';

dotenvConfig();

const PWSH = ['-NoProfile', '-Command'];
const container = process.env.BC_CONTAINER;

function pwsh(script: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync('pwsh', [...PWSH, script], { env, encoding: 'utf8', timeout: 90_000 });
}

function probeReady(): boolean {
  if (!container) return false;
  try {
    pwsh('Import-Module bccontainerhelper -DisableNameChecking');
    return true;
  } catch {
    return false;
  }
}

const ready = probeReady();

/** Ends every BC server session of the test user from inside the container; returns how many. */
function endSessions(): number {
  const out = pwsh(
    `Import-Module bccontainerhelper -DisableNameChecking; ` +
      `$n = Invoke-ScriptInBcContainer -containerName $env:BC_CONTAINER -scriptblock { ` +
      `$c = 0; Get-NAVServerSession -ServerInstance BC | Where-Object { $_.UserID -like '*BCMCP_SESSIONEND' -and $_.SessionID -ge 0 } | ` +
      `ForEach-Object { Remove-NAVServerSession -ServerInstance BC -Tenant default -SessionId $_.SessionID -Force; $c++ }; $c }; ` +
      `Write-Output "REMOVED=$($n | Select-Object -Last 1)"`,
  );
  const m = /REMOVED=(\d+)/.exec(out);
  return m ? Number(m[1]) : 0;
}

describe.skipIf(!ready)('session end server side (integration)', () => {
  let client: Client;
  let transport: StdioClientTransport;
  let stateDir = '';

  beforeAll(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcmcp-session-end-'));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.BC_USERNAME = 'bcmcp_sessionend';
    env.BC_PASSWORD = '1234';
    env.STATE_DIR = stateDir;
    transport = new StdioClientTransport({
      command: process.execPath,
      args: ['node_modules/tsx/dist/cli.mjs', 'src/stdio-server.ts'],
      cwd: REPO_ROOT,
      env,
    });
    client = new Client({ name: 'session-end-test', version: '1.0' });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>) {
    const res = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: any;
      content?: Array<{ type: string; text?: string }>;
    };
    const text = res.content?.find(c => c.type === 'text')?.text ?? '';
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    return { isError: !!res.isError, body, structured: res.structuredContent };
  }

  it('answers SESSION_LOST on the first call after BC ends the session', async () => {
    const open = await call('bc_open_page', { pageId: '22' });
    if (open.isError) console.error('unexpected open error:', JSON.stringify(open.body));
    expect(open.isError).toBe(false);
    const pageContextId: string = (open.structured ?? open.body).pageContextId;
    expect(pageContextId).toBeTruthy();

    const removed = endSessions();
    console.error(`removed BC sessions: ${removed}`);
    expect(removed).toBeGreaterThanOrEqual(1);

    const lost = await call('bc_execute_action', { pageContextId, action: 'Refresh' });
    if (!lost.isError || lost.body?.error?.code !== 'SESSION_LOST') console.error('unexpected body:', JSON.stringify(lost.body));
    expect(lost.isError).toBe(true);
    expect(lost.body.error).toMatchObject({ code: 'SESSION_LOST', retryable: true });
    expect(lost.body.error.details.reconnectFailed).toBe(false);
    expect(lost.body.error.details.impactedPageContextIds).toContain(pageContextId);

    const reopen = await call('bc_open_page', { pageId: '22' });
    if (reopen.isError) console.error('unexpected reopen error:', JSON.stringify(reopen.body));
    expect(reopen.isError).toBe(false);
  }, 120_000);
});
