/**
 * Probe for the 2026-12-02 wizard report: drives fixture page 50993 "MCP Wizard Step Repro"
 * (tests/integration/fixtures/al/wizard-part) through the real stdio server, the reporter's
 * call sequence, and prints what a client sees after each call.
 *
 * Run: BC_BASE_URL=http://cronus29/BC BC_USERNAME=sshadows BC_PASSWORD=1234 \
 *      BC_TENANT_ID=default npx tsx scripts/probe-wizard-steps.ts [direct|dialog]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

const mode = process.argv[2] ?? 'direct';
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['node_modules/tsx/dist/cli.mjs', 'src/stdio-server.ts'],
  env: { ...process.env, LOG_LEVEL: 'warn' } as Record<string, string>,
  stderr: 'ignore',
});
const client = new Client({ name: 'wizard-probe', version: '1.0.0' });
await client.connect(transport);

// deno-lint-ignore no-explicit-any
type Any = any;
async function call(label: string, name: string, args: Record<string, unknown>): Promise<Any> {
  const res: Any = await client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { timeout: 300_000 });
  const body = res.structuredContent ?? JSON.parse(res.content?.[0]?.text ?? 'null');
  const brief = res.isError
    ? `ERROR ${body?.error?.code}: ${body?.error?.message}`
    : JSON.stringify({
      fields: (body?.fields ?? body?.section?.fields ?? body?.sections?.find((s: Any) => s.sectionId === 'header')?.fields)
        ?.map((f: Any) => `${f.name}${f.editable ? '(e)' : ''}${f.tab ? '@' + f.tab : ''}`),
      sections: body?.sections?.map((s: Any) => s.sectionId),
      availableNav: body?.availableNav, closed: body?.closed, dialogs: body?.dialogsOpened?.map((d: Any) => `${d.kind}:${d.pageContextId}`),
      rows: body?.section?.rows?.length,
    });
  console.log(`${label} -> ${brief}`);
  return body;
}

let pc: string;
let listPc: string | undefined;
if (mode === 'dialog') {
  const list = await call('open 371', 'bc_open_page', { pageId: 371 });
  listPc = list.pageContextId;
  const bm = list.sections?.find((s: Any) => s.rows)?.rows?.[0]?.bookmark;
  const run = await call('run wizard action', 'bc_execute_action', { pageContextId: listPc, action: 'MCP Run Step Wizard', bookmark: bm });
  pc = run.dialogsOpened?.[0]?.pageContextId;
} else {
  const open = await call('open 50993', 'bc_open_page', { pageId: 50993 });
  pc = open.pageContextId;
}
await call('read header', 'bc_read_data', { pageContextId: pc });
await call('next -> step 2', 'bc_wizard_navigate', { pageContextId: pc, action: 'next' });
await call('read lines', 'bc_read_data', { pageContextId: pc, section: 'lines' });
await call('next -> step 3', 'bc_wizard_navigate', { pageContextId: pc, action: 'next' });
await call('read header (step 3)', 'bc_read_data', { pageContextId: pc });
await call('next with empty Bank System', 'bc_wizard_navigate', { pageContextId: pc, action: 'next' });
await call('read header after failed next', 'bc_read_data', { pageContextId: pc });
await call('write Bank System', 'bc_write_data', { pageContextId: pc, fields: { 'Bank System': 'X' } });
await call('next -> step 4', 'bc_wizard_navigate', { pageContextId: pc, action: 'next' });
await call('back -> step 3', 'bc_wizard_navigate', { pageContextId: pc, action: 'back' });
await call('cancel', 'bc_wizard_navigate', { pageContextId: pc, action: 'cancel' });
if (listPc) await call('list still valid', 'bc_read_data', { pageContextId: listPc, range: { offset: 0, limit: 1 } });
await client.close();
