// A parameter the tool does not know is refused, not dropped: a Delete with `bookMark` ran on the
// row that happened to be current (live, BC Online 29.2).
import { describe, expect, it, vi } from 'vitest';
import { unknownParameters } from '../../src/mcp/unknown-parameters.js';
import {
  ApiInvokeSchema, AddInEventSchema, ConnectionInfoSchema, ExecuteActionSchema, OpenPageSchema, ReadDataSchema, RunReportSchema, UploadFileSchema, WriteDataSchema,
} from '../../src/mcp/schemas.js';
import { buildToolRegistry, type Operations, type ToolDefinition } from '../../src/mcp/tool-registry.js';
import { MCPHandler } from '../../src/mcp/handler.js';
import { createApiRoutes } from '../../src/api/routes.js';
import { errorBody } from '../helpers/error-body.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('unknownParameters', () => {
  it('names the parameter and the one it is close to', () => {
    expect(unknownParameters(ExecuteActionSchema, { pageContextId: 'p', action: 'Delete', bookMark: 'B2' }))
      .toMatch(/^Unknown parameter "bookMark"\. Did you mean "bookmark"\? Accepted: pageContextId, action, .*Nothing was sent\.$/);
    expect(unknownParameters(ReadDataSchema, { pageContextId: 'p', filter: [] })).toContain('Did you mean "filters"?');
    expect(unknownParameters(OpenPageSchema, { page_id: 22 })).toContain('Did you mean "pageId"?');
  });

  it('lists the accepted names when nothing is close', () => {
    const said = unknownParameters(RunReportSchema, { reportId: 6, landscape: true });
    expect(said).toMatch(/^Unknown parameter "landscape"\. Accepted: (?=.*reportId)(?=.*format)[\w, ]+\. Nothing was sent\.$/);
    expect(unknownParameters(ConnectionInfoSchema, { foo: 1 })).toContain('takes no parameters');
  });

  it('looks into nested objects and lists of objects', () => {
    expect(unknownParameters(ReadDataSchema, {
      pageContextId: 'p', filters: [{ column: 'No.', value: '1' }, { colum: 'City', value: 'x' }], sort: { column: 'No.', dir: 'asc' }, range: { offset: 0, count: 5 },
    })).toMatch(/"filters\[1\]\.colum"\. Did you mean "column"\? Accepted in filters\[1\]: column, value\..*"sort\.dir".*"range\.count"/);
    expect(unknownParameters(OpenPageSchema, { pageId: 22, filters: [{ column: 'No.', val: '1' }] })).toContain('"filters[0].val"');
  });

  it('leaves free-form records and values alone', () => {
    expect(unknownParameters(WriteDataSchema, { pageContextId: 'p', fields: { 'Any Name': 'x' } })).toBeUndefined();
    expect(unknownParameters(ApiInvokeSchema, { actionName: 'Create_X', parameters: { displayName: { deep: 1 } } })).toBeUndefined();
    expect(unknownParameters(AddInEventSchema, { pageContextId: 'p', addIn: 'a', event: 'e', args: [{ any: 1 }] })).toBeUndefined();
    expect(unknownParameters(UploadFileSchema, { pageContextId: 'p', path: '/x' })).toBeUndefined();
  });

  it('reads the schema of every tool, and refuses a stray key on each', () => {
    for (const tool of buildToolRegistry({} as Operations)) {
      expect(unknownParameters(tool.zodSchema, {}), tool.name).toBeUndefined();
      expect(unknownParameters(tool.zodSchema, { zzz: 1 }), tool.name).toContain('"zzz"');
    }
  });
});

describe('where it applies', () => {
  const execute = vi.fn(async () => ({ ok: true, value: {} }));
  const all: ToolDefinition[] = buildToolRegistry({} as Operations).map(t => ({ ...t, execute }));
  const handler = new MCPHandler(all, logger);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result as { content: Array<{ text: string }>; isError?: boolean };

  it('MCP: INVALID_ARGUMENT, and the tool does not run', async () => {
    execute.mockClear();
    const r = await call('bc_execute_action', { pageContextId: 'p', action: 'Delete', bookMark: 'B2' });
    expect(errorBody(r).error).toMatchObject({ code: 'INVALID_ARGUMENT', retryable: false });
    expect(errorBody(r).error.message).toContain('"bookmark"');
    expect(execute).not.toHaveBeenCalled();
  });

  it('MCP: ignores operationId on a read-only tool, and keeps it where it is the tool\'s own', async () => {
    execute.mockClear();
    expect((await call('bc_read_data', { pageContextId: 'p', operationId: 'x' })).isError).toBeUndefined();
    expect((await call('bc_get_operation', { operationId: 'x' })).isError).toBeUndefined();
    expect(execute.mock.calls.map(c => (c as unknown[])[0])).toEqual([{ pageContextId: 'p' }, { operationId: 'x' }]);
  });

  it('REST: 400, and the operation does not run', async () => {
    const writeData = { execute: vi.fn() };
    let status = 0;
    let text = '';
    const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t; } };
    await createApiRoutes({ writeData } as unknown as Operations, logger as never)
      .get('POST /api/v1/pages/write')!({ headers: {} } as never, res as never, { pageContextId: 'p', fields: { Name: 'x' }, rowindex: 2 });
    expect(status).toBe(400);
    expect(JSON.parse(text)).toMatchObject({ code: 'VALIDATION_ERROR', error: expect.stringContaining('Did you mean "rowIndex"?') });
    expect(writeData.execute).not.toHaveBeenCalled();
  });

  it.each([0, '0', 2147483648, '99999999999999'])('refuses page and report id %s before anything is sent', async (id) => {
    execute.mockClear();
    for (const r of [await call('bc_open_page', { pageId: id }), await call('bc_run_report', { reportId: id })]) {
      expect(errorBody(r).error.code).toBe('INVALID_ARGUMENT');
      expect(errorBody(r).error.message).toContain('between 1 and 2147483647');
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('takes the ids at both ends of the range', async () => {
    expect((await call('bc_open_page', { pageId: 1 })).isError).toBeUndefined();
    expect((await call('bc_open_page', { pageId: '2147483647' })).isError).toBeUndefined();
  });
});
