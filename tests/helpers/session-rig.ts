// The server's own wiring (SessionManager, services, lazy tools, REST routes) over fake BC
// sockets, for what happens between calls: overlap, a session lost under one, a company switch.
import { vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { NavigateOperation } from '../../src/operations/navigate.js';
import { SwitchCompanyOperation } from '../../src/operations/switch-company.js';
import { buildToolRegistry, type Operations, type ToolDefinition } from '../../src/mcp/tool-registry.js';
import { createLazyTools } from '../../src/mcp/lazy-tools.js';
import { MCPHandler } from '../../src/mcp/handler.js';
import type { IdempotencyGate } from '../../src/mcp/idempotency-gate.js';
import { createApiRoutes } from '../../src/api/routes.js';
import { ok, type Result } from '../../src/core/result.js';
import type { BCError } from '../../src/core/errors.js';
import { createFakeBCSocket, invokeCompleted, type FakeBCServer, type FakeRequest } from './fake-bc-socket.js';

export interface Interaction { interactionName: string; callbackId: string; formId: string; controlPath: string; params: Record<string, unknown> }
/** What BC answers to one interaction besides InvokeCompleted; undefined when it dealt with the socket itself. */
export type Answer = (i: Interaction, req: FakeRequest, server: FakeBCServer, sessionNo: number) => unknown[] | undefined;

export const raise = (name: string, data: unknown) => ({ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: [name, data] });
export const change = (rootFormId: string, controlPath: string, changes: unknown, formId = rootFormId) => ({
  handlerType: 'DN.LogicalClientChangeHandler',
  parameters: [rootFormId, [{ t: 'PropertyChanges', ControlReference: { controlPath, formId }, Changes: changes }]],
});

class TestSessionManager extends SessionManager {
  protected override delay(): Promise<void> { return Promise.resolve(); }
}

export const quietLogger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

export function sessionRig(answer: Answer, opts: {
  /** Replaces the nth session creation (from 1), e.g. with a failure. */
  create?: (n: number, make: () => BCSession) => Result<BCSession, BCError>;
  gate?: (repo: PageContextRepository, sessionManager: SessionManager) => IdempotencyGate;
  extraTools?: ToolDefinition[];
} = {}) {
  const logger = quietLogger() as never;
  const repo = new PageContextRepository();
  const sent: Array<Interaction & { session: number }> = [];
  let sessions = 0;
  const create = vi.fn(async () => {
    const no = ++sessions;
    const make = () => {
      const { bcws } = createFakeBCSocket((req, server) => {
        if (req.method === 'OpenSession') {
          const company = (req.params[0] as { company?: string }).company ?? 'CRONUS';
          sent.push({ session: no, interactionName: 'OpenSession', callbackId: '', formId: '', controlPath: '', params: { company } });
          return server.reply(req.id, [{ CompanyName: company }]);
        }
        const raw = req.interactions[0] as unknown as Omit<Interaction, 'params'> & { namedParameters: string };
        const i: Interaction = { ...raw, params: JSON.parse(raw.namedParameters) as Record<string, unknown> };
        sent.push({ session: no, ...i });
        const handlers = answer(i, req, server, no);
        if (handlers) server.reply(req.id, [invokeCompleted(i.callbackId), ...handlers]);
      });
      const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('29.0.0.0'), logger, 'default', 5_000, '', { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
      Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
      return session;
    };
    return opts.create ? opts.create(no, make) : ok(make());
  });
  const sessionManager = new TestSessionManager({ create } as never, repo, logger);

  const build = (s: BCSession): Operations => {
    const data = new DataService(s, repo, logger);
    const filters = new FilterService(s, repo, logger);
    const navigation = new NavigationService(s, repo, logger);
    const readData = new ReadDataOperation(data, filters, new SortService(s, repo, logger), repo);
    return {
      readData,
      openPage: new OpenPageOperation(new PageService(s, repo, logger), { readData, filters, logger }),
      writeData: new WriteDataOperation(data, repo),
      navigate: new NavigateOperation(navigation, repo),
      executeAction: new ExecuteActionOperation(new ActionService(s, repo, logger), repo, navigation, { capture: async () => ({ downloads: [], externalUris: [] }) } as never, 100),
      switchCompany: new SwitchCompanyOperation(s, repo, logger),
    } as unknown as Operations;
  };
  let built: Operations | undefined;
  const operations = async (): Promise<Operations> => {
    const s = await sessionManager.getSession();
    if (!built || sessionManager.needsServiceRebuild) {
      built = build(s);
      sessionManager.markServicesRebuilt();
    }
    return built;
  };

  const extra = opts.extraTools ?? [];
  const tools = createLazyTools([...buildToolRegistry({} as Operations), ...extra], {
    ensureTools: async () => [...buildToolRegistry(await operations()), ...extra], sessionManager,
  });
  const gate = opts.gate?.(repo, sessionManager);
  const handler = new MCPHandler(tools, logger, [], gate ? { gate } : {});
  const routes = createApiRoutes({} as Operations, logger, gate, (call, op) =>
    sessionManager.runCall(call, async () => { const o = await operations(); return () => op(o); }));

  return {
    repo, sessionManager, create, sent,
    /** An MCP tools/call: the output value, or `{ error, nextSteps }`. */
    call: async (name: string, args: Record<string, unknown>) => {
      const r = (await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result as { content: Array<{ text: string }> };
      return JSON.parse(r.content[0]!.text);
    },
    rest: async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      let status = 0;
      let text = '';
      const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t; } };
      await routes.get(`POST /api/v1/${path}`)!({ headers } as never, res as never, body);
      return { status, body: JSON.parse(text) };
    },
    names: () => sent.map(i => i.interactionName),
  };
}
