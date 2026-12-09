import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { config as dotenvConfig } from 'dotenv';
import { REPO_ROOT, freePort, spawnNode, killTree, endpointUser } from './helpers/spawn-server.js';

dotenvConfig();

let BASE_URL = '';

describe('MCP Endpoint (integration)', () => {
  let serverProcess: ChildProcess;
  let serverStderr = '';

  beforeAll(async () => {
    const port = await freePort();
    BASE_URL = `http://127.0.0.1:${port}`;
    console.error(`endpoint test port: ${port}`);
    serverProcess = spawnNode(['node_modules/tsx/dist/cli.mjs', 'src/server.ts'], {
      ...process.env,
      PORT: String(port),
      BC_USERNAME: endpointUser(),
    });

    // Capture stderr for debugging
    serverProcess.stderr?.on('data', (chunk: Buffer) => {
      serverStderr += chunk.toString();
    });
    serverProcess.stdout?.on('data', (chunk: Buffer) => {
      serverStderr += chunk.toString(); // capture stdout too for logs
    });

    // Wait for server to be ready (poll /health)
    const maxWait = 30_000;
    const start = Date.now();
    let ready = false;
    while (Date.now() - start < maxWait) {
      try {
        const resp = await fetch(`${BASE_URL}/health`);
        if (resp.ok) {
          ready = true;
          break;
        }
      } catch {
        // Not ready yet
      }
      await new Promise(r => setTimeout(r, 500));
    }

    if (!ready) {
      console.error('Server stderr:\n', serverStderr);
      throw new Error('Server did not become ready within 30s');
    }
  }, 60_000);

  afterAll(async () => {
    if (serverProcess) await killTree(serverProcess);
  });

  async function mcpCall(method: string, params?: unknown): Promise<unknown> {
    const response = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    });
    return response.json();
  }

  it('initializes MCP protocol', async () => {
    const result = await mcpCall('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'test', version: '1.0' },
      capabilities: {},
    }) as any;

    console.error('initialize response:', JSON.stringify(result, null, 2));

    expect(result.error).toBeUndefined();
    expect(result.result).toBeDefined();
    expect(result.result.protocolVersion).toBe('2025-06-18');
    expect(result.result.serverInfo.name).toBe('bc-mcp');
    expect(result.result.capabilities.tools).toBeDefined();
  }, 60_000);

  it('lists one tool per src/operations/*.tool.ts module', async () => {
    const result = await mcpCall('tools/list') as any;
    const tools = result.result.tools;
    const { readdirSync } = await import('node:fs');
    expect(tools).toHaveLength(readdirSync(join(REPO_ROOT, 'src/operations')).filter(f => f.endsWith('.tool.ts')).length);

    const names = tools.map((t: any) => t.name);
    expect(names).toContain('bc_open_page');
    expect(names).toContain('bc_read_data');
    expect(names).toContain('bc_write_data');
    expect(names).toContain('bc_execute_action');
    expect(names).toContain('bc_close_page');
    expect(names).toContain('bc_search_pages');
    expect(names).toContain('bc_navigate');
    expect(names).toContain('bc_respond_dialog');
    expect(names).toContain('bc_switch_company');
    expect(names).toContain('bc_list_companies');
    expect(names).toContain('bc_run_report');
    expect(names).toContain('bc_wizard_navigate');
    expect(names).toContain('bc_lookup');
    expect(names).toContain('bc_query');
    expect(names).toContain('bc_get_operation');
    expect(names).toContain('bc_run_tests');
    expect(names).toContain('bc_upload_file');

    console.error('Tools:', names.join(', '));
  });

  it('opens Customer List (page 22) via tools/call', async () => {
    const result = await mcpCall('tools/call', {
      name: 'bc_open_page',
      arguments: { pageId: '22' },
    }) as any;

    if (result.result?.isError) console.error(result.result.content[0].text);
    // Should not be an error
    expect(result.error).toBeUndefined();
    expect(result.result).toBeDefined();
    expect(result.result.isError).toBeUndefined();

    // Parse the text content
    const content = result.result.content[0].text;
    const data = JSON.parse(content);

    console.error('open_page keys:', Object.keys(data));
    console.error('pageContextId:', data.pageContextId);

    // Verify core shape
    expect(data.pageContextId).toBeTruthy();
    expect(data.pageContextId).toContain('page:22');

    // Should have sections array with a header section
    expect(Array.isArray(data.sections)).toBe(true);
    const header = data.sections.find((s: any) => s.kind === 'header');
    expect(header).toBeDefined();

    // Customer List is a list page -- header section carries rows
    expect(Array.isArray(header.rows)).toBe(true);
    expect(header.rows.length).toBeGreaterThan(0);
    console.error(`Got ${header.rows.length} rows`);
  }, 60_000);
});
