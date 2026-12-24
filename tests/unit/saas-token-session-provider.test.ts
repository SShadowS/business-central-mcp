// BC_AUTH=microsoft: the web client signed in with a token from Microsoft's own sign-in page.
// Flow and wire shapes verified live 2026-12-13 on a BC Online 29.2 demo tenant (deployment/url
// answers anonymously; AUTHENTICATETOKEN accepts a token issued to our own public client).
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request, type IncomingMessage } from 'node:http';
import { SaasTokenSessionProvider } from '../../src/connection/auth/saas-token-session-provider.js';
import { startMicrosoftSignIn, type AuthCodeLoginOptions, type MicrosoftSignInResult } from '../../src/connection/auth/saas/auth-code-login.js';
import { FileTokenCache } from '../../src/connection/auth/token-cache.js';
import { parseSaasUrl } from '../../src/connection/saas-url.js';
import { ok, err, isErr } from '../../src/core/result.js';
import { isNonRetryableSessionCreateError } from '../../src/session/session-create-error.js';
import { AuthenticationError, ConnectionError, ProtocolError, SignInRequiredError, UrlElicitationRequiredError } from '../../src/core/errors.js';
import { OAuthTokenClient, type TokenSet } from '../../src/connection/auth/oauth-token-client.js';
import { OAuthAuthProvider } from '../../src/connection/auth/oauth-provider.js';
import { BCWebSocket } from '../../src/connection/bc-websocket.js';
import { BCSession } from '../../src/session/bc-session.js';
import { ConnectionFactory } from '../../src/connection/connection-factory.js';
import { SessionFactory } from '../../src/session/session-factory.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { makeTestBCConfig } from '../helpers/test-config.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const saas = parseSaasUrl(`https://businesscentral.dynamics.com/${TENANT}/Production`)!;
const CLUSTER = 'bc1-abc.appservices.us.businesscentral.dynamics.com';
const RUNTIME = 'msft1runtime';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const jwt = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const tokens = (accessToken = jwt({ tid: TENANT })): TokenSet =>
  ({ accessToken, refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, tokenType: 'Bearer' });

function fakeBC(opts: { rpcError?: number; errorType?: string; authStatus?: number; deployment?: unknown } = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, body: typeof init?.body === 'string' ? init.body : undefined });
    const json = (v: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
    if (u === `${saas.portalUrl}/deployment/url`) {
      if (opts.deployment) return json(opts.deployment);
      return json({ status: 'Ready', data: `https://${CLUSTER}/?tenant=${RUNTIME}&tid=${TENANT}`, runtimeId: RUNTIME, environmentType: 0, environmentName: 'Production' });
    }
    if (u.startsWith(`https://${CLUSTER}/auth?`)) {
      if (opts.authStatus) return new Response('', { status: opts.authStatus });
      return opts.rpcError
        ? json({ jsonrpc: '2.0', error: { code: opts.rpcError, message: 'refused', errorType: opts.errorType ?? null } })
        : json({ jsonrpc: '2.0', result: { csrfToken: 'csrf-auth' } }, { 'Set-Cookie': 'session=abc; Path=/; Secure; HttpOnly' });
    }
    if (u.endsWith('/csrf')) return json({ csrfToken: 'csrf-tab' });
    if (u.endsWith('/v') || u.endsWith('/boot/browser/desktop')) return new Response('ok', { status: 200 });
    return new Response('unexpected', { status: 404 });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

/** A sign-in the user finished in a browser that opened. */
function provider(fetchFn: typeof fetch, signIn: (opts: AuthCodeLoginOptions) => Promise<MicrosoftSignInResult>, dir = mkdtempSync(join(tmpdir(), 'bc-token-')), client?: OAuthTokenClient) {
  return new SaasTokenSessionProvider({
    saas, clientId: 'client-1', scope: 'https://api.businesscentral.dynamics.com/user_impersonation offline_access',
    stateDir: dir, opener: { open: () => true }, logger, fetchFn, client,
    startSignIn: async (o) => ok({ url: 'http://127.0.0.1:1/start/x', opened: true, result: signIn(o), cancel: () => {} }),
  });
}

const hasIPv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '::1', () => probe.close(() => resolve(true)));
});

describe('SaasTokenSessionProvider', () => {
  it('signs in once, finds the cluster without portal cookies, sends the token to AUTHENTICATETOKEN and mints a tab', async () => {
    const { fetchFn, calls } = fakeBC();
    const token = jwt({ tid: TENANT, aud: 'https://api.businesscentral.dynamics.com' });
    const signIn = vi.fn(async () => ok(tokens(token)));
    const p = provider(fetchFn, signIn);

    expect(p.isAuthenticated()).toBe(false);
    expect(isErr(await p.authenticate())).toBe(false);
    const bound = await p.prepare();
    expect(isErr(bound)).toBe(false);
    if (isErr(bound)) return;
    expect(bound.value.wsUrl).toMatch(new RegExp(`^wss://${CLUSTER}/tenant/${RUNTIME}/tab/[0-9a-f-]+/csh$`));
    expect(bound.value.sessionTenantId).toBe(RUNTIME);
    expect(bound.value.origin).toBe('https://businesscentral.dynamics.com');

    const auth = calls.find(c => c.url.startsWith(`https://${CLUSTER}/auth?`))!;
    expect(new URL(auth.url).searchParams.get('tenant')).toBe(RUNTIME);
    expect(new URL(auth.url).searchParams.get('tid')).toBe(TENANT);
    expect(JSON.parse(auth.body!)).toMatchObject({ method: 'AUTHENTICATETOKEN', params: ['OAUTH', token, false, '', '', ''] });
    expect(p.getWebSocketQueryParams()).toEqual({ csrftoken: 'csrf-tab' });
    expect(p.getWebSocketHeaders().Cookie).toContain('session=abc');

    // The same token serves bc_query, with no second sign-in.
    expect(await p.getAccessToken()).toBe(token);
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('reuses the cluster binding on reconnect: a new tab, no second AUTHENTICATETOKEN', async () => {
    const { fetchFn, calls } = fakeBC();
    const p = provider(fetchFn, (async () => ok(tokens())));
    await p.authenticate();
    await p.prepare();
    await p.prepare();
    expect(calls.filter(c => c.url.includes('/auth?'))).toHaveLength(1);
    expect(calls.filter(c => c.url.endsWith('/csrf'))).toHaveLength(2);
  });

  it('sends the token again after a connect that failed (invalidate), without a second sign-in', async () => {
    const { fetchFn, calls } = fakeBC();
    const signIn = vi.fn(async () => ok(tokens()));
    const p = provider(fetchFn, signIn);
    await p.authenticate();
    await p.prepare();
    p.invalidate();
    await p.prepare();
    expect(calls.filter(c => c.url.includes('/auth?'))).toHaveLength(2);
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('does not open a tab on a binding whose token has expired: refreshes and binds again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { fetchFn, calls } = fakeBC();
      const signIn = vi.fn(async () => ok(tokens('first')));
      const refresh = async () => new Response(JSON.stringify({ access_token: 'second', expires_in: 3600 }), { status: 200 });
      const p = provider(fetchFn, signIn, undefined,
        new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, refresh as unknown as typeof fetch));
      await p.authenticate();
      await p.prepare();
      vi.setSystemTime(Date.now() + 91 * 60_000);
      await p.prepare();
      const sent = calls.filter(c => c.url.includes('/auth?')).map(c => JSON.parse(c.body!).params[1]);
      expect(sent).toEqual(['first', 'second']);
      expect(signIn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unknown environment is named and not retried; one that is not ready reports its status', async () => {
    const prepared = async (deployment: unknown) => {
      const r = await provider(fakeBC({ deployment }).fetchFn, async () => ok(tokens())).prepare();
      if (!isErr(r)) throw new Error('expected an error');
      return r.error;
    };
    const unknown = await prepared({ status: 'DoesNotExist' });
    expect(unknown.message).toContain('no environment "Production"');
    expect(isNonRetryableSessionCreateError(unknown)).toBe(true);
    const updating = await prepared({ status: 'Updating' });
    expect(updating.message).toContain('not ready (status Updating)');
    expect(isNonRetryableSessionCreateError(updating)).toBe(false);
  });

  describe('no browser can be opened', () => {
    const dirOf = () => mkdtempSync(join(tmpdir(), 'bc-token-'));
    function headless(url: boolean) {
      let finish!: (r: MicrosoftSignInResult) => void;
      const result = new Promise<MicrosoftSignInResult>((resolve) => { finish = resolve; });
      const start = vi.fn(async () => ok({
        url: 'http://127.0.0.1:5/start/x', opened: false, result,
        cancel: () => finish(err(new SignInRequiredError('no browser', { openedWindow: false, reason: 'no_display' }))),
      }));
      const p = new SaasTokenSessionProvider({
        saas, clientId: 'client-1', scope: 's', stateDir: dirOf(), opener: { open: () => false }, logger,
        fetchFn: fakeBC().fetchFn, startSignIn: start, elicitation: { url, form: false },
      });
      return { p, start, finish: (r: MicrosoftSignInResult) => finish(r) };
    }

    it('gives the link to a client with URL elicitation; the retry waits for that same sign-in', async () => {
      const { p, start, finish } = headless(true);
      const first = await p.authenticate();
      expect(isErr(first) && first.error).toBeInstanceOf(UrlElicitationRequiredError);
      expect(isErr(first) && (first.error as UrlElicitationRequiredError).elicitations[0]).toMatchObject({ mode: 'url', url: 'http://127.0.0.1:5/start/x' });
      expect(isErr(first) && isNonRetryableSessionCreateError(first.error)).toBe(true);
      const retry = p.getAccessToken();
      finish(ok(tokens('from-link')));
      expect(await retry).toBe('from-link');
      expect(start).toHaveBeenCalledTimes(1);
    });

    it('keeps a sign-in finished before the retry, and starts a new one after a failed one', async () => {
      const done = headless(true);
      await done.p.authenticate();
      done.finish(ok(tokens('early')));
      await new Promise((r) => setImmediate(r));
      expect(await done.p.getAccessToken()).toBe('early');
      expect(done.start).toHaveBeenCalledTimes(1);

      const failed = headless(true);
      await failed.p.authenticate();
      failed.finish(err(new AuthenticationError('declined')));
      await new Promise((r) => setImmediate(r));
      await failed.p.authenticate();
      expect(failed.start).toHaveBeenCalledTimes(2);
    });

    it('is SIGN_IN_REQUIRED for a client without it', async () => {
      const r = await headless(false).p.authenticate();
      expect(isErr(r) && r.error).toMatchObject({ code: 'SIGN_IN_REQUIRED', reason: 'no_display' });
    });
  });

  it('SessionManager starts one sign-in and does not retry SIGN_IN_REQUIRED', async () => {
    const signIn = vi.fn(async () => err(new SignInRequiredError('Sign-in timed out.', { openedWindow: true, reason: 'timeout' })));
    const p = provider(fakeBC().fetchFn, signIn);
    const config = makeTestBCConfig({ baseUrl: saas.portalUrl, authMode: 'SaasToken' });
    const sessions = new SessionFactory(new ConnectionFactory(p, config, logger as never), new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger as never, TENANT);
    const manager = new SessionManager(sessions, new PageContextRepository(), logger as never, { maxRetries: 4, baseDelayMs: 1 });
    await expect(manager.getSession()).rejects.toMatchObject({ code: 'SIGN_IN_REQUIRED' });
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('shares oauth-tokens.json with the device-code sign-in of the default mode, both ways', async () => {
    const noNetwork = vi.fn(async () => { throw new Error('no request expected'); });
    const client = () => new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, noNetwork as unknown as typeof fetch);
    const deviceCode = (stateDir: string) => new OAuthAuthProvider(
      { baseUrl: saas.portalUrl, aadTenantId: TENANT, clientId: 'client-1', scope: 's', stateDir }, logger as never, client());

    const one = mkdtempSync(join(tmpdir(), 'bc-token-'));
    await provider(fakeBC().fetchFn, async () => ok(tokens('microsoft')), one).authenticate();
    expect(await deviceCode(one).getAccessToken()).toBe('microsoft');

    const two = mkdtempSync(join(tmpdir(), 'bc-token-'));
    new FileTokenCache(join(two, 'oauth-tokens.json')).save({
      accessToken: 'device', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, clientId: 'client-1', aadTenantId: TENANT,
    });
    const signIn = vi.fn();
    expect(await provider(fakeBC().fetchFn, signIn, two, client()).getAccessToken()).toBe('device');
    expect(signIn).not.toHaveBeenCalled();
    expect(noNetwork).not.toHaveBeenCalled();
  });

  // Codes: decompiled 28.3 AuthenticateServiceController.AuthenticateToken.
  it.each([
    ['invalid credentials', -32001], ['no licence', -32004], ['user disabled', -32005],
  ])('an account BC refuses (%s) is an authentication error and is dropped, so the next call signs in again', async (_name, rpcError) => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC({ rpcError });
    const signIn = vi.fn(async () => ok(tokens()));
    const p = provider(fetchFn, signIn, dir);
    await p.authenticate();
    const bound = await p.prepare();
    expect(isErr(bound) && bound.error).toBeInstanceOf(AuthenticationError);
    expect(isErr(bound) && bound.error.message).toMatch(/did not accept the Microsoft sign-in/);
    // SessionManager would otherwise retry four times, with a browser window each.
    expect(isErr(bound) && isNonRetryableSessionCreateError(bound.error)).toBe(true);
    expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)).toBeUndefined();
    await p.authenticate();
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(signIn).toHaveBeenLastCalledWith(expect.objectContaining({ pickAccount: true }));
  });

  it.each([
    ['HTTP 401', { authStatus: 401 }], ['HTTP 403', { authStatus: 403 }], ['HTTP 429', { authStatus: 429 }], ['HTTP 503', { authStatus: 503 }],
    ['-32000 (any other error)', { rpcError: -32000 }], ['-32000 with another error type', { rpcError: -32000, errorType: 'NavServerNotFoundException' }], ['-32002 (tenant not found or not accessible)', { rpcError: -32002 }],
  ])('AUTHENTICATETOKEN %s is a retryable outage and keeps the sign-in', async (_name, answer) => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC(answer);
    const p = provider(fetchFn, (async () => ok(tokens())), dir);
    await p.authenticate();
    const bound = await p.prepare();
    expect(isErr(bound) && bound.error).toBeInstanceOf(ConnectionError);
    expect(isErr(bound) && isNonRetryableSessionCreateError(bound.error)).toBe(false);
    expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)).toBeDefined();
  });

  describe('-32000 with errorType NavInvalidSecurityTokenException', () => {
    const invalid = { rpcError: -32000, errorType: 'NavInvalidSecurityTokenException' };
    function setup(afterRefresh?: () => void) {
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      const answer: Parameters<typeof fakeBC>[0] = { ...invalid };
      const { fetchFn, calls } = fakeBC(answer);
      const refresh = vi.fn(async () => {
        if (afterRefresh) { afterRefresh(); delete answer!.rpcError; }
        return new Response(JSON.stringify({ access_token: 'refreshed', expires_in: 3600 }), { status: 200 });
      });
      const signIn = vi.fn(async () => ok(tokens('first')));
      const p = provider(fetchFn, signIn, dir,
        new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, refresh as unknown as typeof fetch));
      const sent = () => calls.filter(c => c.url.includes('/auth?')).map(c => JSON.parse(c.body!).params[1]);
      return { p, refresh, signIn, sent, stored: () => new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT) };
    }

    it('sends a refreshed token in the same call, without a browser', async () => {
      const { p, signIn, sent, stored } = setup(() => {});
      await p.authenticate();
      expect(isErr(await p.prepare())).toBe(false);
      expect(sent()).toEqual(['first', 'refreshed']);
      expect(signIn).toHaveBeenCalledTimes(1);
      expect(stored()?.accessToken).toBe('refreshed');
    });

    it('drops the sign-in when the refreshed token is refused too; the next call shows the account picker', async () => {
      const { p, refresh, signIn, sent, stored } = setup();
      await p.authenticate();
      const bound = await p.prepare();
      expect(isErr(bound) && bound.error).toBeInstanceOf(AuthenticationError);
      expect(isErr(bound) && isNonRetryableSessionCreateError(bound.error)).toBe(true);
      expect(sent()).toEqual(['first', 'refreshed']);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(stored()).toBeUndefined();
      await p.authenticate();
      expect(signIn).toHaveBeenCalledTimes(2);
      expect(signIn).toHaveBeenLastCalledWith(expect.objectContaining({ pickAccount: true }));
    });
  });

  it('OpenSession that keeps refusing opens no second browser window in one call', async () => {
    vi.spyOn(BCWebSocket.prototype, 'connect').mockResolvedValue(ok(undefined));
    vi.spyOn(BCSession.prototype, 'close').mockImplementation(() => {});
    vi.spyOn(BCSession.prototype, 'initialize').mockResolvedValue(err(new ProtocolError(
      'JSON-RPC error: {"code":3,"errorType":"Microsoft.Dynamics.Nav.Types.NavCancelCredentialPromptException"}')));
    try {
      const { fetchFn } = fakeBC();
      const signIn = vi.fn(async () => ok(tokens()));
      const refresh = vi.fn(async () => new Response(JSON.stringify({ access_token: 'refreshed', expires_in: 3600 }), { status: 200 }));
      const p = provider(fetchFn, signIn, undefined,
        new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, refresh as unknown as typeof fetch));
      const config = makeTestBCConfig({ baseUrl: saas.portalUrl, authMode: 'SaasToken' });
      const sessions = new SessionFactory(new ConnectionFactory(p, config, logger as never), new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger as never, TENANT);
      const manager = new SessionManager(sessions, new PageContextRepository(), logger as never, { maxRetries: 4, baseDelayMs: 1 });
      await expect(manager.getSession()).rejects.toMatchObject({ code: 'AUTHENTICATION_ERROR' });
      expect([signIn.mock.calls.length, refresh.mock.calls.length]).toEqual([1, 1]);
      await expect(manager.getSession()).rejects.toMatchObject({ code: 'AUTHENTICATION_ERROR' });
      expect(signIn).toHaveBeenCalledTimes(2);
      expect(signIn).toHaveBeenLastCalledWith(expect.objectContaining({ pickAccount: true }));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a token endpoint that never answers ends as an outage and keeps the sign-in', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), 20);
      return c.signal;
    });
    try {
      const hanging = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
      const client = new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, hanging as unknown as typeof fetch);
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      const cache = new FileTokenCache(join(dir, 'oauth-tokens.json'));
      cache.save({ accessToken: 'old', refreshToken: 'rt-old', expiresAt: 0, clientId: 'client-1', aadTenantId: TENANT });
      const signIn = vi.fn();
      const r = await provider(fakeBC().fetchFn, signIn, dir, client).authenticate();
      expect(isErr(r) && r.error).toBeInstanceOf(ConnectionError);
      expect(signIn).not.toHaveBeenCalled();
      expect(cache.load('client-1', TENANT)?.refreshToken).toBe('rt-old');
    } finally {
      limit.mockRestore();
    }
  });

  describe('an expired token', () => {
    const expired = (dir: string) => new FileTokenCache(join(dir, 'oauth-tokens.json')).save({
      accessToken: 'old', refreshToken: 'rt-old', expiresAt: 0, clientId: 'client-1', aadTenantId: TENANT,
    });
    const clientWith = (fetchFn: () => Promise<Response>) =>
      new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, fetchFn as unknown as typeof fetch);
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status });

    it('is refreshed without a browser', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      expired(dir);
      const signIn = vi.fn();
      const p = provider(fakeBC().fetchFn, signIn, dir,
        clientWith(async () => json(200, { access_token: 'new', expires_in: 3600 })));
      expect(await p.getAccessToken()).toBe('new');
      expect(signIn).not.toHaveBeenCalled();
      // Entra may answer without a new refresh token: the old one stays.
      expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)?.refreshToken).toBe('rt-old');
    });

    it.each([
      ['no network', async () => { throw new Error('ENOTFOUND'); }],
      ['a 503 page', async () => new Response('<html>', { status: 503 })],
    ])('%s while refreshing keeps the refresh token and opens no browser', async (_name, fetchFn) => {
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      expired(dir);
      const signIn = vi.fn();
      const p = provider(fakeBC().fetchFn, signIn, dir, clientWith(fetchFn));
      const r = await p.authenticate();
      expect(isErr(r) && r.error).toBeInstanceOf(ConnectionError);
      expect(signIn).not.toHaveBeenCalled();
      expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)?.refreshToken).toBe('rt-old');
    });

    it('signs in again when Entra refuses the refresh token', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      expired(dir);
      const signIn = vi.fn(async () => ok(tokens('fresh')));
      const p = provider(fakeBC().fetchFn, signIn, dir,
        clientWith(async () => json(400, { error: 'invalid_grant', error_description: 'expired' })));
      expect(await p.getAccessToken()).toBe('fresh');
    });
  });

  it('credentialsRejected: rebinds, then refreshes the token, then signs in again', async () => {
    const { fetchFn, calls } = fakeBC();
    const signIn = vi.fn(async () => ok(tokens()));
    const refresh = vi.fn(async () => new Response(JSON.stringify({ access_token: 'refreshed', expires_in: 3600 }), { status: 200 }));
    const p = provider(fetchFn, signIn, undefined,
      new OAuthTokenClient({ aadTenantId: TENANT, clientId: 'client-1', scope: 's' }, refresh as unknown as typeof fetch));
    const connect = async () => { await p.authenticate(); expect(isErr(await p.prepare())).toBe(false); };
    const binds = () => calls.filter(c => c.url.includes('/auth?')).length;

    await connect();
    await connect(); // warm: the binding is reused
    expect(binds()).toBe(1);
    p.credentialsRejected();
    await connect();
    expect([binds(), refresh.mock.calls.length, signIn.mock.calls.length]).toEqual([2, 0, 1]);
    p.credentialsRejected(); // right after a fresh binding
    await connect();
    expect([binds(), refresh.mock.calls.length, signIn.mock.calls.length]).toEqual([3, 1, 1]);
    expect(JSON.parse(calls.filter(c => c.url.includes('/auth?')).at(-1)!.body!).params[1]).toBe('refreshed');
    p.credentialsRejected();
    await connect();
    expect([binds(), refresh.mock.calls.length, signIn.mock.calls.length]).toEqual([4, 1, 2]);

    // The new sign-in and a session that opened each start over with a refresh.
    p.credentialsRejected();
    await connect();
    expect([refresh.mock.calls.length, signIn.mock.calls.length]).toEqual([2, 2]);
    p.sessionOpened();
    p.unboundCluster();
    await connect();
    p.credentialsRejected();
    await connect();
    expect([refresh.mock.calls.length, signIn.mock.calls.length]).toEqual([3, 2]);
  });

  it('a new process reuses the cached token: no browser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC();
    await provider(fetchFn, (async () => ok(tokens())), dir).authenticate();
    const signIn = vi.fn(async () => ok(tokens()));
    await provider(fetchFn, signIn, dir).authenticate();
    expect(signIn).not.toHaveBeenCalled();
  });

  it('a sign-in error reaches bc_query as the typed error', async () => {
    const { fetchFn } = fakeBC();
    const p = provider(fetchFn, (async () => err(new AuthenticationError('Microsoft sign-in failed: access_denied'))));
    await expect(p.getAccessToken()).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('startMicrosoftSignIn (authorization code + PKCE, loopback)', () => {
  const get = (url: URL | string) => new Promise<{ headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
    request(url, res => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ headers: res.headers, body }));
    }).on('error', reject).end();
  });
  const signInWithMicrosoft = async (opts: AuthCodeLoginOptions): Promise<MicrosoftSignInResult> => {
    const started = await startMicrosoftSignIn(opts);
    return isErr(started) ? started : started.value.result;
  };
  /** What the browser does: open the loopback start URL, land on Microsoft, come back with an answer. */
  async function browse(startUrl: string, params: Record<string, string>, host = '127.0.0.1', shown?: (page: string) => void): Promise<URL> {
    // cmd /c start cuts an unquoted URL at the first of these.
    expect(startUrl).not.toMatch(/[&|<>^%\s]/);
    const authorize = new URL((await get(startUrl)).headers.location!);
    const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
    // A browser resolves "localhost" to 127.0.0.1 or ::1.
    redirect.hostname = host;
    for (const [k, v] of Object.entries({ state: authorize.searchParams.get('state')!, ...params })) redirect.searchParams.set(k, v);
    const page = await get(redirect);
    shown?.(page.body);
    return authorize;
  }

  it('opens Microsoft\'s authorize page with PKCE and exchanges the returned code', async () => {
    let browsed: Promise<URL> | undefined;
    const exchange = vi.fn(async () => ok(tokens()));
    const r = await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'client-1', scope: 'scope-x', loginHint: 'a@b.c', exchange,
      opener: { open: (url) => { browsed = browse(url, { code: 'the-code' }); return true; } },
    });
    expect(isErr(r)).toBe(false);
    const authorize = await browsed;
    expect(authorize!.origin + authorize!.pathname).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    expect(authorize!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize!.searchParams.get('login_hint')).toBe('a@b.c');
    expect(authorize!.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+$/);
    const [code, verifier, redirectUri] = exchange.mock.calls[0]! as unknown as [string, string, string];
    expect(code).toBe('the-code');
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(redirectUri).toBe(authorize!.searchParams.get('redirect_uri'));
  });

  it('reports an Entra error and does not exchange', async () => {
    const exchange = vi.fn();
    const r = await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'client-1', scope: 's', exchange,
      opener: { open: (url) => { void browse(url, { error: 'access_denied', error_description: 'The user declined' }); return true; } },
    });
    expect(isErr(r) && r.error.message).toMatch(/access_denied: The user declined/);
    expect(isErr(r) && r.error.context).toMatchObject({ nonRetryable: true });
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each([
    ['Signed in', ok(tokens())],
    ['did not complete', err(new AuthenticationError('Token request failed'))],
  ])('the browser page says "%s" only once the code exchange has ended that way', async (text, exchanged) => {
    let page = '';
    let whileExchanging = '';
    let browsed: Promise<URL> | undefined;
    await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'c', scope: 's',
      exchange: async () => {
        await new Promise((r) => setTimeout(r, 30));
        whileExchanging = page;
        return exchanged;
      },
      opener: { open: (url) => { browsed = browse(url, { code: 'x' }, '127.0.0.1', (p) => { page = p; }); return true; } },
    });
    await browsed;
    expect(whileExchanging).toBe('');
    expect(page).toContain(text);
  });

  it('an exchange that throws still answers the page and ends in an error', async () => {
    let browsed: Promise<URL> | undefined;
    let page = '';
    const r = await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'c', scope: 's', exchange: async () => { throw new Error('boom'); },
      opener: { open: (url) => { browsed = browse(url, { code: 'x' }, '127.0.0.1', (p) => { page = p; }); return true; } },
    });
    await browsed;
    expect(isErr(r) && r.error).toBeInstanceOf(AuthenticationError);
    expect(isErr(r) && r.error.context).toMatchObject({ nonRetryable: true });
    expect(page).toContain('did not complete');
  });

  it('ignores answers with a wrong state and malformed requests', async () => {
    const exchange = vi.fn(async () => ok(tokens()));
    const statuses: Array<number | undefined> = [];
    const raw = (port: string, path: string) => new Promise<number | undefined>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
    });
    const r = await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'client-1', scope: 's', exchange,
      opener: { open: (url) => {
        void (async () => {
          const { port } = new URL(url);
          statuses.push(await raw(port, '/?state=forged&code=evil'), await raw(port, '//'), await raw(port, '/start/guess'));
          await browse(url, { code: 'real' });
        })();
        return true;
      } },
    });
    expect(isErr(r)).toBe(false);
    expect(statuses).toEqual([400, 400, 404]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledWith('real', expect.any(String), expect.any(String));
  });

  it.skipIf(!hasIPv6)('takes the answer on ::1 too, where a browser may send http://localhost', async () => {
    const r = await signInWithMicrosoft({
      aadTenantId: TENANT, clientId: 'c', scope: 's', exchange: async () => ok(tokens('v6')),
      opener: { open: (url) => { void browse(url, { code: 'x' }, '[::1]'); return true; } },
    });
    expect(!isErr(r) && r.value.accessToken).toBe('v6');
  });

  it('without a browser the link still works until cancelled; without an answer: timeout', async () => {
    const base = { aadTenantId: TENANT, clientId: 'c', scope: 's', exchange: async () => ok(tokens('late')) };
    const link = await startMicrosoftSignIn({ ...base, opener: { open: () => false } });
    if (isErr(link)) throw link.error;
    expect(link.value.opened).toBe(false);
    await browse(link.value.url, { code: 'x' });
    const answered = await link.value.result;
    expect(!isErr(answered) && answered.value.accessToken).toBe('late');

    const dropped = await startMicrosoftSignIn({ ...base, opener: { open: () => false } });
    if (isErr(dropped)) throw dropped.error;
    dropped.value.cancel();
    const cancelled = await dropped.value.result;
    expect(isErr(cancelled) && cancelled.error).toMatchObject({ code: 'SIGN_IN_REQUIRED', reason: 'no_display' });
    await expect(get(dropped.value.url)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const late = await signInWithMicrosoft({ ...base, opener: { open: () => true }, timeoutMs: 50 });
    expect(isErr(late) && late.error).toMatchObject({ code: 'SIGN_IN_REQUIRED', reason: 'timeout' });
  });
});
