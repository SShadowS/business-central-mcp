import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { Operations } from '../mcp/tool-registry.js';
import { executeReadData } from '../operations/read-data.tool.js';
import type { Logger } from '../core/logger.js';
import { BCError } from '../core/errors.js';
import { bcErrorToHttp } from './middleware.js';
import { pageOf, type CallRecord, type SessionCall } from '../session/call-record.js';
import { invalidOperationId, isAmbiguousFailure, outcomeUnknown, type IdempotencyGate } from '../mcp/idempotency-gate.js';
import {
  OpenPageSchema,
  ReadDataSchema,
  WriteDataSchema,
  ExecuteActionSchema,
  ClosePageSchema,
  SearchPagesSchema,
  NavigateSchema,
} from '../mcp/schemas.js';

type RouteHandler = (req: IncomingMessage, res: ServerResponse, body: unknown) => Promise<void>;
type Op = (ops: Operations, input: never) => Promise<unknown>;

/** Runs an operation in the session's line of calls (`SessionManager.runCall`), on the session's own operations. */
export type RunOnSession = (call: SessionCall, op: (ops: Operations) => Promise<unknown>) => Promise<unknown>;

/**
 * REST routes. Mutating routes run through the same replay gate as their MCP
 * tool (named by `tool`), keyed by the `Idempotency-Key` header, so one key
 * means one operation on both transports. Without a gate (or a key) they run
 * ungated.
 */
export function createApiRoutes(
  ops: Operations,
  logger: Logger,
  gate?: IdempotencyGate,
  runOnSession: RunOnSession = (_call, op) => op(ops),
): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>();

  const route = (path: string, schema: z.ZodType, op: Op, tool?: string): void => {
    routes.set(`POST /api/v1/${path}`, async (req, res, body) => {
      const mutating = tool !== undefined;
      const key = mutating && gate ? req.headers?.['idempotency-key'] : undefined;
      const badKey = key === undefined ? undefined : invalidOperationId(key);
      if (badKey) return send(res, 400, { error: `Idempotency-Key ${badKey}`, code: 'VALIDATION_ERROR' });
      const parsed = schema.safeParse(body);
      if (!parsed.success) return send(res, 400, { error: parsed.error.message, code: 'VALIDATION_ERROR' });
      const exec = (record: CallRecord) => runOp(() => runOnSession(
        { pageContextId: pageOf(parsed.data), record },
        sessionOps => op(sessionOps, parsed.data as never),
      ), record);

      if (key === undefined) return sendRun(res, await exec({}), mutating);
      const gated = await gate!.run(tool!, key as string, parsed.data, exec);
      switch (gated.kind) {
        case 'ran': return sendRun(res, gated.outcome, true);
        case 'replayed':
          logger.info(`REST ${path}: replayed Idempotency-Key result`);
          return send(res, 200, gated.value, { 'Idempotent-Replayed': 'true' });
        case 'reused': return send(res, 422, { error: gated.message, code: 'OPERATION_ID_REUSED' });
        case 'inDoubt': return send(res, 409, { error: gated.message, ...gated.state });
      }
    });
  };

  route('pages/open', OpenPageSchema, (o, input) => o.openPage.execute(input));
  route('pages/read', ReadDataSchema, (o, input) => executeReadData(o, input));
  route('pages/write', WriteDataSchema, (o, input) => o.writeData.execute(input), 'bc_write_data');
  route('pages/action', ExecuteActionSchema, (o, input) => o.executeAction.execute(input), 'bc_execute_action');
  route('pages/close', ClosePageSchema, (o, input) => o.closePage.execute(input), 'bc_close_page');
  route('search', SearchPagesSchema, (o, input) => o.searchPages.execute(input));
  route('navigate', NavigateSchema, (o, input) => o.navigate.execute(input));

  return routes;
}

interface Run { record: CallRecord; value?: unknown; failure?: { code?: string; message: string }; error?: unknown }

/** Run an operation, folding a throw into a failure so the gate can classify it. */
async function runOp(op: () => Promise<unknown>, record: CallRecord): Promise<Run> {
  try {
    const r = await op() as { ok: boolean; value?: unknown; error?: { code?: string; message?: string } };
    if (r.ok) return { record, value: r.value };
    return { record, failure: { code: r.error?.code, message: r.error?.message ?? 'Unknown error' }, error: r.error };
  } catch (e) {
    return { record, failure: { code: e instanceof BCError ? e.code : undefined, message: e instanceof Error ? e.message : String(e) }, error: e };
  }
}

/**
 * Success -> 200 with the value. Failure -> 401 (sign-in), 504 (timeout),
 * 503 (other ambiguous: session lost, transport, protocol, aborted), 500
 * (untyped), else 400 (BC gave a definite answer). Ambiguous failures of a
 * mutating route that sent something carry replaySafe:false: the change may have committed.
 */
function sendRun(res: ServerResponse, run: Run, mutating: boolean): void {
  if (!run.failure) return send(res, 200, run.value);
  const { code, message } = run.failure;
  const body = run.error instanceof BCError ? bcErrorToHttp(run.error).body : { error: message, ...(code ? { code } : {}) };
  const ambiguous = isAmbiguousFailure(code);
  if (mutating && outcomeUnknown(code, run.record)) body['replaySafe'] = false;
  const status = run.error instanceof BCError && run.error.authRequired ? 401
    : code === 'TIMEOUT_ERROR' ? 504
    : code === undefined ? 500
    : ambiguous ? 503
    : 400;
  send(res, status, body);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
