import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { MCPHandler, URL_ELICITATION_JSONRPC_CODE } from '../../src/mcp/handler.js';
import type { ToolDefinition } from '../../src/mcp/tool-registry.js';
import { SessionLostError, BusinessError, BusinessValidationError, SignInRequiredError, UrlElicitationRequiredError } from '../../src/core/errors.js';
import { ClientElicitationPort } from '../../src/mcp/elicitation-port.js';
import { errorBody } from '../helpers/error-body.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdempotencyGate } from '../../src/mcp/idempotency-gate.js';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';

const pkgVersion = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeRequest(method: string, params?: unknown, id: unknown = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

/** Build a minimal ToolDefinition with a controllable execute mock */
function makeTool(
  name: string,
  zodSchema: z.ZodType = z.object({}),
  execute: ToolDefinition['execute'] = vi.fn().mockResolvedValue({ ok: true, value: { result: 'ok' } }),
): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {} },
    zodSchema,
    execute,
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
}

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — initialize', () => {
  it('returns protocolVersion, serverInfo, and capabilities', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('initialize'));
    expect(res.error).toBeUndefined();
    const result = res.result as Record<string, unknown>;
    expect(result.protocolVersion).toBeTypeOf('string');
    expect(result.serverInfo).toMatchObject({ name: 'bc-mcp', version: pkgVersion });
    expect(result.capabilities).toMatchObject({
      tools: { listChanged: false },
      resources: expect.any(Object),
    });
    // The prompts capability is advertised only when the handler is given
    // prompts; this bare handler has none.
    expect((result.capabilities as Record<string, unknown>).prompts).toBeUndefined();
  });

  it('sets elicitationPort.url when the client advertises elicitation.url', async () => {
    const port = new ClientElicitationPort();
    const handler = new MCPHandler([], makeLogger(), [], { elicitationPort: port });
    await handler.handleRequest(makeRequest('initialize', { capabilities: { elicitation: { url: {} } } }));
    expect(port.url).toBe(true);
    expect(port.form).toBe(true);
  });

  it('leaves elicitationPort.url false for omitted or form-only elicitation', async () => {
    const port = new ClientElicitationPort();
    const handler = new MCPHandler([], makeLogger(), [], { elicitationPort: port });
    await handler.handleRequest(makeRequest('initialize', { capabilities: { elicitation: {} } }));
    expect(port.url).toBe(false);
    expect(port.form).toBe(true);
  });

  it('sets isInitialized to true after the call', async () => {
    const handler = new MCPHandler([], makeLogger());
    expect(handler.isInitialized).toBe(false);
    await handler.handleRequest(makeRequest('initialize'));
    expect(handler.isInitialized).toBe(true);
  });

  it('preserves request id in response', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('initialize', undefined, 42));
    expect(res.id).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// notifications/initialized
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — notifications/initialized', () => {
  it('returns an empty result object', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('notifications/initialized'));
    expect(res.error).toBeUndefined();
    expect(res.result).toBeDefined();
  });

  it('does not set isInitialized', async () => {
    const handler = new MCPHandler([], makeLogger());
    await handler.handleRequest(makeRequest('notifications/initialized'));
    expect(handler.isInitialized).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// tools/list
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/list', () => {
  it('returns an empty tools array when no tools registered', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/list'));
    const result = res.result as { tools: unknown[] };
    expect(result.tools).toEqual([]);
  });

  it('maps each tool to {name, description, inputSchema, annotations}', async () => {
    const schema = { type: 'object', properties: { x: { type: 'string' } } };
    const tool = makeTool('bc_test');
    tool.inputSchema = schema;
    const handler = new MCPHandler([tool], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/list'));
    const result = res.result as { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toEqual({
      name: 'bc_test', description: 'bc_test description', inputSchema: schema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
  });

  it('lists all registered tools', async () => {
    const tools = [makeTool('bc_a'), makeTool('bc_b'), makeTool('bc_c')];
    const handler = new MCPHandler(tools, makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/list'));
    const result = res.result as { tools: Array<{ name: string }> };
    expect(result.tools.map(t => t.name)).toEqual(['bc_a', 'bc_b', 'bc_c']);
  });
});

// ---------------------------------------------------------------------------
// tools/call — routing and validation
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/call: missing / unknown tool', () => {
  it('returns error -32602 when params.name is absent', async () => {
    const handler = new MCPHandler([makeTool('bc_x')], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call', {}));
    expect(res.error).toMatchObject({ code: -32602, message: expect.stringContaining('Missing tool name') });
    expect(res.result).toBeUndefined();
  });

  it('returns error -32602 when params is undefined', async () => {
    const handler = new MCPHandler([makeTool('bc_x')], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call'));
    expect(res.error).toMatchObject({ code: -32602 });
  });

  it('returns error -32602 when tool name is not found', async () => {
    const handler = new MCPHandler([makeTool('bc_x')], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_unknown' }));
    expect(res.error).toMatchObject({ code: -32602, message: expect.stringContaining('bc_unknown') });
    expect(res.result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// tools/call — Zod validation failure
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/call: zod validation failure', () => {
  it('returns isError:true with validation message when input does not match schema', async () => {
    const schema = z.object({ requiredField: z.string() });
    const execute = vi.fn();
    const tool = makeTool('bc_strict', schema, execute);
    const handler = new MCPHandler([tool], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_strict', arguments: { wrongField: 123 } }));
    expect(res.error).toBeUndefined();
    const result = res.result as { content: Array<{ type: string; text: string }>; structuredContent: { error: { code: string; category: string } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.type).toBe('text');
    expect(errorBody(res.result).error.code).toBe('INVALID_ARGUMENT');
    expect(errorBody(res.result).error.category).toBe('validation');
    // execute must NOT have been called
    expect(execute).not.toHaveBeenCalled();
  });

  it('treats missing arguments as empty object for zod (passes z.object({}))', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true, value: {} });
    const tool = makeTool('bc_empty', z.object({}), execute);
    const handler = new MCPHandler([tool], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_empty' /* no arguments key */ }));
    expect(res.error).toBeUndefined();
    const result = res.result as { isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(execute).toHaveBeenCalledWith({}, expect.anything());
  });
});

// ---------------------------------------------------------------------------
// tools/call — happy path
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/call: success', () => {
  it('returns text content with JSON-stringified value and no isError on ok result', async () => {
    const payload = { pageContextId: 'session:page:1', fields: [{ name: 'No_', value: '1000' }] };
    const execute = vi.fn().mockResolvedValue({ ok: true, value: payload });
    const handler = new MCPHandler([makeTool('bc_open', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_open', arguments: {} }));
    expect(res.error).toBeUndefined();
    const result = res.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.type).toBe('text');
    expect(JSON.parse(result.content[0]!.text)).toEqual(payload);
  });

  it('passes validated (parsed) arguments to execute', async () => {
    const schema = z.object({ pageId: z.number() });
    const execute = vi.fn().mockResolvedValue({ ok: true, value: null });
    const tool = makeTool('bc_typed', schema, execute);
    const handler = new MCPHandler([tool], makeLogger());

    await handler.handleRequest(makeRequest('tools/call', { name: 'bc_typed', arguments: { pageId: 27 } }));
    expect(execute).toHaveBeenCalledWith({ pageId: 27 }, expect.anything());
  });
});

// ---------------------------------------------------------------------------
// tools/call — err result (returned, not thrown)
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/call: err result', () => {
  it('returns isError:true with formatted BCError when err has a code', async () => {
    const errObj = { code: 'VALIDATION_ERROR', message: 'Name is required.' };
    const execute = vi.fn().mockResolvedValue({ ok: false, error: errObj });
    const handler = new MCPHandler([makeTool('bc_w', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_w', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string }; nextSteps: string[] }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('VALIDATION_ERROR');
    expect(errorBody(res.result).error.message).toContain('Name is required.');
    // VALIDATION_ERROR's registered hint is reused as the first nextStep
    expect(errorBody(res.result).nextSteps[0]).toContain('bc_write_data');
  });

  it('returns "Error: <message>" when err has no code', async () => {
    const errObj = { message: 'something went wrong' };
    const execute = vi.fn().mockResolvedValue({ ok: false, error: errObj });
    const handler = new MCPHandler([makeTool('bc_w2', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_w2', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('INTERNAL_ERROR');
    expect(errorBody(res.result).error.message).toBe('something went wrong');
  });

  it('returns "Unknown error" fallback when err object has no message', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: false, error: {} });
    const handler = new MCPHandler([makeTool('bc_w3', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_w3', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Unknown error');
  });
});

// ---------------------------------------------------------------------------
// tools/call — thrown exceptions
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — tools/call: thrown BCError', () => {
  it('returns JSON-RPC -32042 when execute throws UrlElicitationRequiredError', async () => {
    const elic = new UrlElicitationRequiredError([{
      mode: 'url',
      elicitationId: '00000000-0000-0000-0000-000000000001',
      url: 'http://127.0.0.1:1/?k=test',
      message: 'Sign in to Business Central in the window that opened.',
    }]);
    const execute = vi.fn().mockRejectedValue(elic);
    const handler = new MCPHandler([makeTool('bc_open_page', z.object({}), execute)], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_open_page', arguments: {} }));
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(URL_ELICITATION_JSONRPC_CODE);
    expect(res.error?.data).toEqual({ elicitations: elic.elicitations });
  });

  it('returns result.isError for SignInRequiredError, not -32042', async () => {
    const signIn = new SignInRequiredError('A display is required to sign in to Business Central Online.', {
      openedWindow: false,
      reason: 'no_display',
    });
    const execute = vi.fn().mockRejectedValue(signIn);
    const handler = new MCPHandler([makeTool('bc_open_page', z.object({}), execute)], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_open_page', arguments: {} }));
    expect(res.error).toBeUndefined();
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; details: Record<string, unknown> }; nextSteps: string[] }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('SIGN_IN_REQUIRED');
    expect(errorBody(res.result).error.details.reason).toBe('no_display');
    expect(errorBody(res.result).nextSteps[0]).toMatch(/login|window/i);
  });

  it('returns isError:true with formatBcError output when execute throws BCError subclass', async () => {
    const bcErr = new BusinessError({ bcText: 'Cannot post invoice.', severity: 'Error', source: 'message' });
    const execute = vi.fn().mockRejectedValue(bcErr);
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_post', z.object({}), execute)], logger);

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_post', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('BUSINESS_ERROR');
    expect(errorBody(res.result).error.message).toContain('Cannot post invoice.');
    // Non-SessionLost BCError should log at error level
    expect(logger.error).toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('logs at info level (not error) when execute throws SessionLostError', async () => {
    const sessionErr = new SessionLostError('Session died', ['ctx:1', 'ctx:2']);
    const execute = vi.fn().mockRejectedValue(sessionErr);
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_op', z.object({}), execute)], logger);

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_op', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('SESSION_LOST');
    expect(errorBody(res.result).error.message).toContain('Session died');
    // SessionLostError -> info, not error
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('ctx:1'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('includes hint for SessionLostError', async () => {
    const sessionErr = new SessionLostError('gone', []);
    const execute = vi.fn().mockRejectedValue(sessionErr);
    const handler = new MCPHandler([makeTool('bc_gone', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_gone', arguments: {} }));
    expect(errorBody(res.result).nextSteps[0]).toContain('bc_open_page');
  });

  it('returns SessionLostError recovery state structurally', async () => {
    const sessionErr = new SessionLostError('lost', ['pcA', 'pcB'], { reconnectFailed: true });
    const execute = vi.fn().mockRejectedValue(sessionErr);
    const handler = new MCPHandler([makeTool('bc_lost', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_lost', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; details: Record<string, unknown> } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('SESSION_LOST');
    // Array -> JSON string (scalar-only details); reconnectFailed stays a boolean.
    expect(errorBody(res.result).error.details.impactedPageContextIds).toEqual(['pcA', 'pcB']);
    expect(errorBody(res.result).error.details.reconnectFailed).toBe(true);
    expect(JSON.parse(result.content[0]!.text).error.details.reconnectFailed).toBe(true);
  });

  it('includes impacted context ids in logger message for SessionLostError', async () => {
    const sessionErr = new SessionLostError('lost', ['pcA', 'pcB']);
    const execute = vi.fn().mockRejectedValue(sessionErr);
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_x', z.object({}), execute)], logger);

    await handler.handleRequest(makeRequest('tools/call', { name: 'bc_x', arguments: {} }));
    const logCall = (logger.info as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(logCall).toContain('pcA');
    expect(logCall).toContain('pcB');
  });

  it('logs "none" when SessionLostError has no impacted context ids', async () => {
    const sessionErr = new SessionLostError('lost', []);
    const execute = vi.fn().mockRejectedValue(sessionErr);
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_y', z.object({}), execute)], logger);

    await handler.handleRequest(makeRequest('tools/call', { name: 'bc_y', arguments: {} }));
    const logCall = (logger.info as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(logCall).toContain('none');
  });

  it('returns isError:true with "Tool error:" prefix for non-BCError thrown', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('disk full'));
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_z', z.object({}), execute)], logger);

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_z', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('INTERNAL_ERROR');
    expect(errorBody(res.result).error.message).toBe('disk full');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });

  it('handles non-Error throws (string) gracefully', async () => {
    const execute = vi.fn().mockRejectedValue('raw string error');
    const handler = new MCPHandler([makeTool('bc_str', z.object({}), execute)], makeLogger());

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_str', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('raw string error');
  });

  it('forwards BusinessValidationError as BCError with VALIDATION_ERROR code', async () => {
    const validationErr = new BusinessValidationError([{ description: 'Name too long', field: 'Name', controlPath: 'server:c[1]/c[0]', descriptionShort: null }]);
    const execute = vi.fn().mockRejectedValue(validationErr);
    const logger = makeLogger();
    const handler = new MCPHandler([makeTool('bc_val', z.object({}), execute)], logger);

    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_val', arguments: {} }));
    const result = res.result as { content: Array<{ text: string }>; structuredContent: { error: { code: string; message: string; details: Record<string, unknown> } }; isError: boolean };
    expect(result.isError).toBe(true);
    expect(errorBody(res.result).error.code).toBe('VALIDATION_ERROR');
    expect(errorBody(res.result).error.message).toContain('Name too long');
    // One entry per field: caption, controlPath, message. A null descriptionShort is dropped.
    expect(errorBody(res.result).error.details.fieldErrors).toEqual([{ field: 'Name', controlPath: 'server:c[1]/c[0]', message: 'Name too long' }]);
    expect(logger.error).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// resources/list
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — resources/list', () => {
  it('returns an empty resources array', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('resources/list'));
    expect(res.error).toBeUndefined();
    expect((res.result as { resources: unknown[] }).resources).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resources/read
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — resources/read', () => {
  it('returns error -32601 Resource not found', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('resources/read', { uri: 'bc://anything' }));
    expect(res.result).toBeUndefined();
    expect(res.error).toMatchObject({ code: -32601, message: expect.stringContaining('not found') });
  });
});

// ---------------------------------------------------------------------------
// prompts/list
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — prompts/list', () => {
  it('returns an empty prompts array', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('prompts/list'));
    expect(res.error).toBeUndefined();
    expect((res.result as { prompts: unknown[] }).prompts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// prompts/get
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — prompts/get', () => {
  it('returns error -32602 for an unknown prompt', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('prompts/get', { name: 'no-such-prompt' }));
    expect(res.result).toBeUndefined();
    expect(res.error).toMatchObject({ code: -32602, message: expect.stringContaining('Unknown prompt') });
  });
});

// ---------------------------------------------------------------------------
// Unknown method
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — unknown method', () => {
  it('returns -32601 with method name in message', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('totally/unknown'));
    expect(res.error).toMatchObject({ code: -32601, message: expect.stringContaining('totally/unknown') });
  });

  it('preserves request id on unknown method', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('no/method', undefined, 'req-99'));
    expect(res.id).toBe('req-99');
    expect(res.error?.code).toBe(-32601);
  });
});

// ---------------------------------------------------------------------------
// JSON-RPC envelope invariants
// ---------------------------------------------------------------------------

describe('MCPHandler.handleRequest — JSON-RPC envelope', () => {
  it('always returns jsonrpc:"2.0"', async () => {
    const handler = new MCPHandler([], makeLogger());
    for (const method of ['initialize', 'tools/list', 'resources/list', 'unknown']) {
      const res = await handler.handleRequest(makeRequest(method, undefined, method));
      expect(res.jsonrpc).toBe('2.0');
    }
  });

  it('echoes null id correctly', async () => {
    const handler = new MCPHandler([], makeLogger());
    const res = await handler.handleRequest(makeRequest('initialize', undefined, null));
    expect(res.id).toBeNull();
  });
});

// Recorded flow 2026-11-24: every response carried its value twice (pretty-printed text +
// structuredContent), and the same ~1.1 KB operationId description sat on 11 tools.
describe('MCPHandler payload size', () => {
  it('renders success text as compact JSON', async () => {
    const handler = new MCPHandler([makeTool('bc_x', z.object({}), vi.fn().mockResolvedValue({ ok: true, value: { a: 1, b: [1, 2] } }))], makeLogger());
    const res = await handler.handleRequest(makeRequest('tools/call', { name: 'bc_x', arguments: {} }));
    expect((res.result as { content: Array<{ text: string }> }).content[0]!.text).toBe('{"a":1,"b":[1,2]}');
  });

  it('explains operationId once in the server instructions, not on every tool', async () => {
    const mutating = { ...makeTool('bc_w'), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } } as ToolDefinition;
    const gate = new IdempotencyGate(new OperationLedger(mkdtempSync(join(tmpdir(), 'bcmcp-size-'))), makeLogger() as never);
    const handler = new MCPHandler([mutating], makeLogger(), [], { gate });
    const init = await handler.handleRequest(makeRequest('initialize', {}));
    expect((init.result as { instructions?: string }).instructions).toMatch(/operationId[\s\S]*OPERATION_IN_DOUBT[\s\S]*replaySafe/);
    const list = await handler.handleRequest(makeRequest('tools/list'));
    const tool = (list.result as { tools: Array<{ inputSchema: { properties: Record<string, { description: string }> } }> }).tools[0]!;
    expect(tool.inputSchema.properties['operationId']!.description.length).toBeLessThan(200);
  });
});
