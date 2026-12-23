import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionManager } from '../../src/session/session-manager.js';
import { CompanyNotRestoredError, SessionLostError, SignInRequiredError, AuthenticationError } from '../../src/core/errors.js';
import { ok, err } from '../../src/core/result.js';
import { ConnectionError } from '../../src/core/errors.js';

// Minimal mock types
function createMockSession(alive = true) {
  return {
    isAlive: alive,
    isInitialized: true,
    close: vi.fn(),
    invoke: vi.fn(),
    openFormIds: new Set<string>(),
  };
}

function createMockSessionFactory(sessionOrError: 'error' | ReturnType<typeof createMockSession> = createMockSession()) {
  return {
    create: vi.fn(async () => {
      if (sessionOrError === 'error') {
        return err(new ConnectionError('connection refused'));
      }
      return ok(sessionOrError);
    }),
  };
}

function createMockPageContextRepo() {
  return {
    listPageContextIds: vi.fn(() => ['ctx:1', 'ctx:2']),
    clearAll: vi.fn(),
    size: 2,
  };
}

function createMockLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

/** SessionManager subclass that skips real delays */
class TestSessionManager extends SessionManager {
  protected override delay(_ms: number): Promise<void> {
    return Promise.resolve();
  }
}

describe('SessionManager', () => {
  let logger: ReturnType<typeof createMockLogger>;
  let repo: ReturnType<typeof createMockPageContextRepo>;

  beforeEach(() => {
    logger = createMockLogger();
    repo = createMockPageContextRepo();
  });

  it('creates a session on first call', async () => {
    const mockSession = createMockSession();
    const factory = createMockSessionFactory(mockSession);
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    const session = await mgr.getSession();
    expect(session).toBe(mockSession);
    expect(factory.create).toHaveBeenCalledOnce();
  });

  it('routes modal-reconcile FormClosed events to the page-context repository (#36)', async () => {
    const mockSession = createMockSession() as ReturnType<typeof createMockSession> & { onBackgroundEvents?: (e: unknown[]) => void };
    const applyEvents = vi.fn();
    const mgr = new TestSessionManager(createMockSessionFactory(mockSession) as any, { ...repo, applyEvents } as any, logger as any);

    await mgr.getSession();
    const closed = [{ type: 'FormClosed', formId: 'M1' }];
    mockSession.onBackgroundEvents!(closed);
    expect(applyEvents).toHaveBeenCalledWith(closed);
  });

  it('returns existing alive session without recreating', async () => {
    const mockSession = createMockSession();
    const factory = createMockSessionFactory(mockSession);
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    await mgr.getSession();
    const session2 = await mgr.getSession();
    expect(session2).toBe(mockSession);
    expect(factory.create).toHaveBeenCalledOnce(); // Only one create call
  });

  it('throws SessionLostError when session is dead, after creating new session', async () => {
    const aliveSession = createMockSession(true);
    const newSession = createMockSession(true);

    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(ok(aliveSession))
        .mockResolvedValueOnce(ok(newSession)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    // First call succeeds
    const s1 = await mgr.getSession();
    expect(s1).toBe(aliveSession);

    // Now mark the session as dead by mutating isAlive
    (aliveSession as any).isAlive = false;

    // Next call should detect death, recover, and throw SessionLostError
    await expect(mgr.getSession()).rejects.toThrow(SessionLostError);

    // Verify recovery actions
    expect(aliveSession.close).toHaveBeenCalled();
    expect(repo.clearAll).toHaveBeenCalled();
    expect(factory.create).toHaveBeenCalledTimes(2);
    expect(mgr.needsServiceRebuild).toBe(true);
  });

  it('SessionLostError includes impacted page context IDs', async () => {
    const aliveSession = createMockSession(true);
    const newSession = createMockSession(true);

    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(ok(aliveSession))
        .mockResolvedValueOnce(ok(newSession)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    await mgr.getSession();
    (aliveSession as any).isAlive = false;

    try {
      await mgr.getSession();
      expect.fail('Should have thrown SessionLostError');
    } catch (e) {
      expect(e).toBeInstanceOf(SessionLostError);
      expect((e as SessionLostError).impactedPageContextIds).toEqual(['ctx:1', 'ctx:2']);
    }
  });

  it('subsequent call after recovery returns the new session', async () => {
    const aliveSession = createMockSession(true);
    const newSession = createMockSession(true);

    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(ok(aliveSession))
        .mockResolvedValueOnce(ok(newSession)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    await mgr.getSession();
    (aliveSession as any).isAlive = false;

    // First call after death throws SessionLostError
    await expect(mgr.getSession()).rejects.toThrow(SessionLostError);

    // Second call should return the new session
    const s = await mgr.getSession();
    expect(s).toBe(newSession);
  });

  it('throws SessionLostError with reconnectFailed when all retries exhausted', async () => {
    const aliveSession = createMockSession(true);

    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(ok(aliveSession))
        .mockResolvedValue(err(new ConnectionError('recovery failed'))),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 2, baseDelayMs: 100 });

    await mgr.getSession();
    (aliveSession as any).isAlive = false;

    try {
      await mgr.getSession();
      expect.fail('Should have thrown SessionLostError');
    } catch (e) {
      expect(e).toBeInstanceOf(SessionLostError);
      expect((e as SessionLostError).reconnectFailed).toBe(true);
    }
  });

  it('throws the last BCError when first-create retries are exhausted', async () => {
    const last = new ConnectionError('deployment did not return Ready');
    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(err(new ConnectionError('AUTHENTICATETOKEN HTTP 503')))
        .mockResolvedValue(err(last)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 1, baseDelayMs: 1 });

    await expect(mgr.getSession()).rejects.toBe(last);
    expect(factory.create).toHaveBeenCalledTimes(2);
  });

  it('does not retry SignInRequiredError and throws it as-is', async () => {
    const signIn = new SignInRequiredError('need sign-in', { openedWindow: false, reason: 'no_display' });
    const factory = {
      create: vi.fn().mockResolvedValue(err(signIn)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 4, baseDelayMs: 100 });
    await expect(mgr.getSession()).rejects.toBe(signIn);
    expect(factory.create).toHaveBeenCalledOnce();
  });

  it('does not retry AuthenticationError with nonRetryable context', async () => {
    const authErr = new AuthenticationError('bad password', { nonRetryable: true });
    const factory = {
      create: vi.fn().mockResolvedValue(err(authErr)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 4, baseDelayMs: 100 });
    await expect(mgr.getSession()).rejects.toBe(authErr);
    expect(factory.create).toHaveBeenCalledOnce();
  });

  it('retries bare AuthenticationError (NTLM transport)', async () => {
    const authErr = new AuthenticationError('network blip');
    const factory = {
      create: vi.fn().mockResolvedValue(err(authErr)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 2, baseDelayMs: 1 });
    await expect(mgr.getSession()).rejects.toBe(authErr);
    expect(factory.create).toHaveBeenCalledTimes(3);
  });

  it('close() closes the session', async () => {
    const mockSession = createMockSession(true);
    const factory = createMockSessionFactory(mockSession);
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    await mgr.getSession();
    mgr.close();
    expect(mockSession.close).toHaveBeenCalled();
    expect(mgr.currentSession).toBeNull();
  });

  it('needsServiceRebuild is reset by markServicesRebuilt', async () => {
    const aliveSession = createMockSession(true);
    const newSession = createMockSession(true);

    const factory = {
      create: vi.fn()
        .mockResolvedValueOnce(ok(aliveSession))
        .mockResolvedValueOnce(ok(newSession)),
    };
    const mgr = new TestSessionManager(factory as any, repo as any, logger as any);

    await mgr.getSession();
    (aliveSession as any).isAlive = false;

    await expect(mgr.getSession()).rejects.toThrow(SessionLostError);
    expect(mgr.needsServiceRebuild).toBe(true);

    mgr.markServicesRebuilt();
    expect(mgr.needsServiceRebuild).toBe(false);
  });
});

describe('SessionManager.recoverAfterFatal', () => {
  const protocolErr = { ok: false, error: { code: 'PROTOCOL_ERROR', message: 'JSON-RPC error: ... InvalidSessionException ...' } };

  function setup() {
    const first = createMockSession();
    const second = createMockSession();
    const factory = { create: vi.fn().mockResolvedValueOnce(ok(first)).mockResolvedValueOnce(ok(second)) };
    const repo = createMockPageContextRepo();
    const mgr = new TestSessionManager(factory as any, repo as any, createMockLogger() as any);
    return { first, second, factory, repo, mgr };
  }

  it('recovers at once when the call ended the session: SESSION_LOST instead of a bare PROTOCOL_ERROR', async () => {
    const { first, factory, repo, mgr } = setup();
    await mgr.getSession();
    first.isAlive = false; // BCSession.markDead on a fatal RPC error (InvalidSessionException)

    const thrown = await mgr.recoverAfterFatal(protocolErr).catch(e => e);

    expect(thrown).toBeInstanceOf(SessionLostError);
    expect((thrown as SessionLostError).impactedPageContextIds).toEqual(['ctx:1', 'ctx:2']);
    expect((thrown as SessionLostError).reconnectFailed).toBe(false);
    expect(factory.create).toHaveBeenCalledTimes(2);
    expect(repo.clearAll).toHaveBeenCalled();
  });

  it('leaves a PROTOCOL_ERROR alone while the session is alive', async () => {
    const { factory, mgr } = setup();
    await mgr.getSession();
    await expect(mgr.recoverAfterFatal(protocolErr)).resolves.toBe(protocolErr);
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  it('leaves other results alone, even on a dead session (the next call recovers)', async () => {
    const { first, factory, mgr } = setup();
    await mgr.getSession();
    first.isAlive = false;
    const success = { ok: true, value: 1 };
    const definite = { ok: false, error: { code: 'INVALID_BOOKMARK', message: 'stale bookmark' } };
    await expect(mgr.recoverAfterFatal(success)).resolves.toBe(success);
    await expect(mgr.recoverAfterFatal(definite)).resolves.toBe(definite);
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  describe('company after a reconnect', () => {
    const repo = createMockPageContextRepo();
    const logger = createMockLogger();
    const session = (company: string, switchTo: 'works' | 'fails' = 'works') => {
      const s = {
        ...createMockSession(),
        companyName: company,
        changeCompany: vi.fn(async (name: string) => {
          if (switchTo === 'fails') return err(new ConnectionError('no such company'));
          s.companyName = name;
          return ok([]);
        }),
      };
      return s;
    };
    const lost = (mgr: SessionManager) => mgr.getSession().then(() => undefined, (e: unknown) => e as SessionLostError);

    async function dieAndReconnect(...next: Array<ReturnType<typeof session> | 'error'>) {
      const first = session('SWITCHED');
      const queue: unknown[] = [first, ...next];
      const factory = { create: vi.fn(async () => {
        const s = queue.shift();
        return s === 'error' || s === undefined ? err(new ConnectionError('down')) : ok(s);
      }) };
      const mgr = new TestSessionManager(factory as any, repo as any, logger as any, { maxRetries: 0, baseDelayMs: 1 });
      await mgr.getSession();
      first.isAlive = false;
      return { mgr, error: await lost(mgr) };
    }

    it('switches the new session back and names the company', async () => {
      const next = session('DEFAULT');
      const { mgr, error } = await dieAndReconnect(next);
      expect(next.changeCompany).toHaveBeenCalledWith('SWITCHED');
      expect(error).toBeInstanceOf(SessionLostError);
      expect(error!.message).toContain('in company "SWITCHED", as before');
      expect([error!.company, error!.previousCompany]).toEqual(['SWITCHED', undefined]);
      expect((await mgr.getSession()).companyName).toBe('SWITCHED');
    });

    it('does not switch when BC opens the same company', async () => {
      const next = session('SWITCHED');
      await dieAndReconnect(next);
      expect(next.changeCompany).not.toHaveBeenCalled();
    });

    it('says so when switching back fails', async () => {
      const { error } = await dieAndReconnect(session('DEFAULT', 'fails'));
      expect(error!.message).toContain('in company "DEFAULT", NOT in "SWITCHED"');
      expect([error!.company, error!.previousCompany]).toEqual(['DEFAULT', 'SWITCHED']);
    });

    it('still restores the company when the first reconnect failed', async () => {
      const next = session('DEFAULT');
      const { mgr, error } = await dieAndReconnect('error', next);
      expect(error!.reconnectFailed).toBe(true);
      expect((await mgr.getSession()).companyName).toBe('SWITCHED');
    });

    it('gives no concurrent caller the session before it is back in its company', async () => {
      const first = session('SWITCHED');
      const next = session('DEFAULT');
      let release = () => {};
      next.changeCompany.mockImplementation(async (name: string) => {
        await new Promise<void>(r => { release = r; });
        next.companyName = name;
        return ok([]);
      });
      const queue = [first, next];
      const mgr = new TestSessionManager({ create: vi.fn(async () => ok(queue.shift())) } as any, repo as any, logger as any);
      await mgr.getSession();
      first.isAlive = false;
      const a = lost(mgr);
      await vi.waitFor(() => expect(next.changeCompany).toHaveBeenCalled());
      const b = lost(mgr);
      release();
      expect([(await a)?.message, (await b)?.message]).toEqual([expect.stringContaining('as before'), expect.stringContaining('as before')]);
    });

    it('still knows the company when the new session dies while switching back', async () => {
      const dying = session('DEFAULT');
      dying.changeCompany.mockImplementation(async () => { dying.isAlive = false; return err(new ConnectionError('closed')); });
      const { mgr, error } = await dieAndReconnect(dying, session('DEFAULT'));
      expect(error!.reconnectFailed).toBe(true);
      expect(error!.message).toContain('ended while switching back to company "SWITCHED"');
      expect(error!.message).not.toContain('recreated');
      expect(error!.impactedPageContextIds).toEqual(['ctx:1', 'ctx:2']);
      expect(dying.close).toHaveBeenCalled();
      expect(mgr.currentSession).toBeNull();
      expect((await mgr.getSession()).companyName).toBe('SWITCHED');
    });

    it('refuses calls in the other company until one is chosen', async () => {
      const { mgr } = await dieAndReconnect(session('DEFAULT', 'fails'));
      await mgr.getSession();
      let refused: unknown;
      try { mgr.requireCompany(); } catch (e) { refused = e; }
      expect(refused).toBeInstanceOf(CompanyNotRestoredError);
      expect(refused).toMatchObject({ code: 'COMPANY_NOT_RESTORED', company: 'DEFAULT', previousCompany: 'SWITCHED' });
      expect(mgr.company).toBe('SWITCHED');
      mgr.companyChosen();
      expect(() => mgr.requireCompany()).not.toThrow();
      expect(mgr.company).toBe('DEFAULT');
    });

    it('refuses nothing once the session is back in its company', async () => {
      const { mgr } = await dieAndReconnect(session('DEFAULT'));
      expect(() => mgr.requireCompany()).not.toThrow();
      expect(mgr.company).toBe('SWITCHED');
    });

    it('goes for the original company again when the session in the other one dies too', async () => {
      const stray = session('DEFAULT', 'fails');
      const { mgr } = await dieAndReconnect(stray, session('DEFAULT'));
      stray.isAlive = false;
      expect((await lost(mgr))!.message).toContain('in company "SWITCHED", as before');
      expect(() => mgr.requireCompany()).not.toThrow();
    });

    it('refuses the first call after a failed reconnect when the company cannot be restored', async () => {
      const { mgr } = await dieAndReconnect('error', session('DEFAULT', 'fails'));
      expect((await lost(mgr))!.message).toContain('NOT in "SWITCHED"');
    });
  });
});
