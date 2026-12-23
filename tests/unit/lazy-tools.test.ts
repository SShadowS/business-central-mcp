// The lazy tool wrapper shared by the HTTP and stdio entry points (#74 regression
// guard): real SessionManager + real BCSession over a fake socket, so a dead session
// must surface as SessionLostError, not PROTOCOL_ERROR.
import { describe, it, expect, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { CompanyNotRestoredError, SessionLostError } from '../../src/core/errors.js';
import { ok, err } from '../../src/core/result.js';
import { createLazyTools } from '../../src/mcp/lazy-tools.js';
import { buildToolRegistry, type ToolDefinition } from '../../src/mcp/tool-registry.js';
import { createFakeBCSocket, invokeCompleted, type FakeScript } from '../helpers/fake-bc-socket.js';
import { z } from 'zod';

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

class TestSessionManager extends SessionManager {
  protected override delay(): Promise<void> { return Promise.resolve(); }
}

const INVALID_SESSION = { code: 1, errorType: 'Microsoft.Dynamics.Framework.UI.InvalidSessionException', message: 'An error has occurred' };
const settles = (e: { type: string }) => e.type === 'InvokeCompleted';

function harness(scripts: FakeScript[]) {
  let n = 0;
  const newFakeSession = () => {
    const { bcws } = createFakeBCSocket(scripts[Math.min(n++, scripts.length - 1)]!);
    const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger() as never, 'default', 5_000, '',
      { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
    Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
    return session;
  };
  const factory = { create: vi.fn(async () => ok(newFakeSession())) };
  const repo = new PageContextRepository();
  repo.create('pc:22', 'root-22');
  const sessionManager = new TestSessionManager(factory as never, repo, logger() as never);

  const def = (name: string, extra: Partial<ToolDefinition>): ToolDefinition =>
    ({ name, description: name, inputSchema: {}, zodSchema: z.any(), annotations: { readOnlyHint: true, openWorldHint: false }, execute: async () => 'static', ...extra });
  const free = def('free', { sessionIndependent: true, execute: async () => 'free' });
  const inv = def('inv', {});
  const real = def('inv', {
    execute: async () => sessionManager.currentSession!.invoke({ type: 'OpenForm', query: 'page=22&tenant=default' }, settles),
  });
  const tools = createLazyTools([free, inv], {
    ensureTools: async () => { await sessionManager.getSession(); return [free, real]; },
    sessionManager,
  });
  const call = (name: string) => tools.find(t => t.name === name)!.execute({});
  return { factory, call };
}

const reply: FakeScript = (req, s) => s.reply(req.id, [invokeCompleted(req.interactions[0]!.callbackId!)]);

describe('createLazyTools after a reconnect that could not go back to the company', () => {
  // Session 1 is in "My Company" and dies; session 2 opens in CRONUS and BC refuses the switch back.
  async function stray(chooseResult: unknown = ok({})) {
    const session = (companyName: string) => ({ isAlive: true, companyName, close: vi.fn(), changeCompany: vi.fn(async () => err(new Error('no'))) });
    const queue = [session('My Company'), session('CRONUS')];
    const first = queue[0]!;
    const sessionManager = new TestSessionManager({ create: async () => ok(queue.shift()) } as never, new PageContextRepository(), logger() as never);
    const ran: string[] = [];
    const def = (name: string, extra: Partial<ToolDefinition> = {}, result: unknown = ok({})): ToolDefinition => ({
      name, description: name, inputSchema: {}, zodSchema: z.any(), annotations: { readOnlyHint: true, openWorldHint: false },
      execute: async () => { ran.push(name); return result; }, ...extra,
    });
    const defs = [def('free', { sessionIndependent: true }), def('write'), def('list', { companyNotRestored: 'runs' }), def('switch', { companyNotRestored: 'chooses' }, chooseResult)];
    const tools = createLazyTools(defs, { ensureTools: async () => { await sessionManager.getSession(); return defs; }, sessionManager });
    const call = (name: string) => tools.find(t => t.name === name)!.execute({});
    await call('write');
    first.isAlive = false;
    expect(await call('write').catch(e => e)).toBeInstanceOf(SessionLostError);
    ran.length = 0;
    return { call, ran, sessionManager };
  }

  it('refuses session-bound tools on every call, without running them', async () => {
    const { call, ran } = await stray();
    expect(await call('write').catch(e => e)).toBeInstanceOf(CompanyNotRestoredError);
    expect(await call('write').catch(e => e)).toBeInstanceOf(CompanyNotRestoredError);
    expect(ran).toEqual([]);
  });

  it('runs session-independent and company tools, and everything after a switch', async () => {
    const { call, ran } = await stray();
    await call('free');
    await call('list');
    expect(await call('write').catch(e => e)).toBeInstanceOf(CompanyNotRestoredError);
    await call('switch');
    await call('write');
    expect(ran).toEqual(['free', 'list', 'switch', 'write']);
  });

  it('keeps refusing after a switch that failed', async () => {
    const { call } = await stray(err({ code: 'COMPANY_NOT_FOUND', message: 'x' }));
    await call('switch');
    expect(await call('write').catch(e => e)).toBeInstanceOf(CompanyNotRestoredError);
  });

  it('marks exactly the two company tools in the real registry', () => {
    const marked = buildToolRegistry({} as never).filter(t => t.companyNotRestored).map(t => [t.name, t.companyNotRestored]);
    expect(marked.sort()).toEqual([['bc_list_companies', 'runs'], ['bc_switch_company', 'chooses']]);
  });
});

describe('createLazyTools', () => {
  it('runs a session-independent tool without creating a session', async () => {
    const { factory, call } = harness([reply]);
    expect(await call('free')).toBe('free');
    expect(factory.create).not.toHaveBeenCalled();
  });

  it('creates the session once for two calls', async () => {
    const { factory, call } = harness([reply]);
    await call('inv');
    await call('inv');
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  it('turns InvalidSessionException into SessionLostError and recovers', async () => {
    const { factory, call } = harness([(req, s) => s.error(req.id, INVALID_SESSION), reply]);
    const lost = await call('inv').catch(e => e);
    expect(lost).toBeInstanceOf(SessionLostError);
    expect((lost as SessionLostError).impactedPageContextIds).toEqual(['pc:22']);
    expect(factory.create).toHaveBeenCalledTimes(2);
    expect(await call('inv')).toMatchObject({ ok: true });
    expect(factory.create).toHaveBeenCalledTimes(2);
  });

  it('passes a PROTOCOL_ERROR on a live session through', async () => {
    const { factory, call } = harness([(req, s) => s.error(req.id, { code: 2, errorType: 'SomeOtherException', message: 'x' })]);
    expect(await call('inv')).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR' } });
    expect(factory.create).toHaveBeenCalledTimes(1);
  });
});
