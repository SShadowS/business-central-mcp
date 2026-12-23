// BC_AUTH=microsoft: the web client signed in with a token from Microsoft's own sign-in page.
// Flow and wire shapes verified live 2026-12-13 on a BC Online 29.2 demo tenant (deployment/url
// answers anonymously; AUTHENTICATETOKEN accepts a token issued to our own public client).
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, type IncomingMessage } from 'node:http';
import { SaasTokenSessionProvider } from '../../src/connection/auth/saas-token-session-provider.js';
import { signInWithMicrosoft } from '../../src/connection/auth/saas/auth-code-login.js';
import { FileTokenCache } from '../../src/connection/auth/token-cache.js';
import { parseSaasUrl } from '../../src/connection/saas-url.js';
import { ok, err, isErr } from '../../src/core/result.js';
import { isNonRetryableSessionCreateError } from '../../src/session/session-create-error.js';
import { AuthenticationError, ConnectionError } from '../../src/core/errors.js';
import { OAuthTokenClient, type TokenSet } from '../../src/connection/auth/oauth-token-client.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const saas = parseSaasUrl(`https://businesscentral.dynamics.com/${TENANT}/Production`)!;
const CLUSTER = 'bc1-abc.appservices.us.businesscentral.dynamics.com';
const RUNTIME = 'msft1runtime';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const jwt = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const tokens = (accessToken = jwt({ tid: TENANT })): TokenSet =>
  ({ accessToken, refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, tokenType: 'Bearer' });

function fakeBC(opts: { refuse?: boolean; authStatus?: number } = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, body: typeof init?.body === 'string' ? init.body : undefined });
    const json = (v: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
    if (u === `${saas.portalUrl}/deployment/url`) {
      return json({ status: 'Ready', data: `https://${CLUSTER}/?tenant=${RUNTIME}&tid=${TENANT}`, runtimeId: RUNTIME, environmentType: 0, environmentName: 'Production' });
    }
    if (u.startsWith(`https://${CLUSTER}/auth?`)) {
      if (opts.authStatus) return new Response('', { status: opts.authStatus });
      return opts.refuse
        ? json({ jsonrpc: '2.0', error: { code: -32001, message: 'invalid credentials' } })
        : json({ jsonrpc: '2.0', result: { csrfToken: 'csrf-auth' } }, { 'Set-Cookie': 'session=abc; Path=/; Secure; HttpOnly' });
    }
    if (u.endsWith('/csrf')) return json({ csrfToken: 'csrf-tab' });
    if (u.endsWith('/v') || u.endsWith('/boot/browser/desktop')) return new Response('ok', { status: 200 });
    return new Response('unexpected', { status: 404 });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

function provider(fetchFn: typeof fetch, signIn: typeof signInWithMicrosoft, dir = mkdtempSync(join(tmpdir(), 'bc-token-')), client?: OAuthTokenClient) {
  return new SaasTokenSessionProvider({
    saas, clientId: 'client-1', scope: 'https://api.businesscentral.dynamics.com/user_impersonation offline_access',
    stateDir: dir, opener: { open: () => true }, logger, fetchFn, signIn, client,
  });
}

describe('SaasTokenSessionProvider', () => {
  it('signs in once, finds the cluster without portal cookies, sends the token to AUTHENTICATETOKEN and mints a tab', async () => {
    const { fetchFn, calls } = fakeBC();
    const token = jwt({ tid: TENANT, aud: 'https://api.businesscentral.dynamics.com' });
    const signIn = vi.fn(async () => ok(tokens(token)));
    const p = provider(fetchFn, signIn as unknown as typeof signInWithMicrosoft);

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
    const p = provider(fetchFn, (async () => ok(tokens())) as unknown as typeof signInWithMicrosoft);
    await p.authenticate();
    await p.prepare();
    p.invalidate();
    await p.prepare();
    expect(calls.filter(c => c.url.includes('/auth?'))).toHaveLength(1);
    expect(calls.filter(c => c.url.endsWith('/csrf'))).toHaveLength(2);
  });

  it('a token BC refuses is an authentication error and is dropped, so the next call signs in again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC({ refuse: true });
    const signIn = vi.fn(async () => ok(tokens()));
    const p = provider(fetchFn, signIn as unknown as typeof signInWithMicrosoft, dir);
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

  it.each([429, 503])('AUTHENTICATETOKEN HTTP %i is a retryable outage and keeps the sign-in', async (authStatus) => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC({ authStatus });
    const p = provider(fetchFn, (async () => ok(tokens())) as unknown as typeof signInWithMicrosoft, dir);
    await p.authenticate();
    const bound = await p.prepare();
    expect(isErr(bound) && bound.error).toBeInstanceOf(ConnectionError);
    expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)).toBeDefined();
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
      const p = provider(fakeBC().fetchFn, signIn as unknown as typeof signInWithMicrosoft, dir,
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
      const p = provider(fakeBC().fetchFn, signIn as unknown as typeof signInWithMicrosoft, dir, clientWith(fetchFn));
      const r = await p.authenticate();
      expect(isErr(r) && r.error).toBeInstanceOf(ConnectionError);
      expect(signIn).not.toHaveBeenCalled();
      expect(new FileTokenCache(join(dir, 'oauth-tokens.json')).load('client-1', TENANT)?.refreshToken).toBe('rt-old');
    });

    it('signs in again when Entra refuses the refresh token', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
      expired(dir);
      const signIn = vi.fn(async () => ok(tokens('fresh')));
      const p = provider(fakeBC().fetchFn, signIn as unknown as typeof signInWithMicrosoft, dir,
        clientWith(async () => json(400, { error: 'invalid_grant', error_description: 'expired' })));
      expect(await p.getAccessToken()).toBe('fresh');
    });
  });

  it('credentialsRejected: rebinds, then refreshes the token, then signs in again', async () => {
    const { fetchFn, calls } = fakeBC();
    const signIn = vi.fn(async () => ok(tokens()));
    const refresh = vi.fn(async () => new Response(JSON.stringify({ access_token: 'refreshed', expires_in: 3600 }), { status: 200 }));
    const p = provider(fetchFn, signIn as unknown as typeof signInWithMicrosoft, undefined,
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
  });

  it('a new process reuses the cached token: no browser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-token-'));
    const { fetchFn } = fakeBC();
    await provider(fetchFn, (async () => ok(tokens())) as unknown as typeof signInWithMicrosoft, dir).authenticate();
    const signIn = vi.fn(async () => ok(tokens()));
    await provider(fetchFn, signIn as unknown as typeof signInWithMicrosoft, dir).authenticate();
    expect(signIn).not.toHaveBeenCalled();
  });

  it('a sign-in error reaches bc_query as the typed error', async () => {
    const { fetchFn } = fakeBC();
    const p = provider(fetchFn, (async () => err(new AuthenticationError('Microsoft sign-in failed: access_denied'))) as unknown as typeof signInWithMicrosoft);
    await expect(p.getAccessToken()).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('signInWithMicrosoft (authorization code + PKCE, loopback)', () => {
  const get = (url: URL | string) => new Promise<IncomingMessage>((resolve, reject) => {
    request(url, res => { res.resume(); resolve(res); }).on('error', reject).end();
  });
  /** What the browser does: open the loopback start URL, land on Microsoft, come back with an answer. */
  async function browse(startUrl: string, params: Record<string, string>): Promise<URL> {
    // cmd /c start cuts an unquoted URL at the first of these.
    expect(startUrl).not.toMatch(/[&|<>^%\s]/);
    const authorize = new URL((await get(startUrl)).headers.location!);
    const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
    // Node resolves "localhost" to 127.0.0.1 or ::1; the listener is on 127.0.0.1.
    redirect.hostname = '127.0.0.1';
    for (const [k, v] of Object.entries({ state: authorize.searchParams.get('state')!, ...params })) redirect.searchParams.set(k, v);
    await get(redirect);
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

  it('without a browser: SIGN_IN_REQUIRED no_display; without an answer: timeout', async () => {
    const exchange = vi.fn();
    const none = await signInWithMicrosoft({ aadTenantId: TENANT, clientId: 'c', scope: 's', exchange, opener: { open: () => false } });
    expect(isErr(none) && none.error).toMatchObject({ code: 'SIGN_IN_REQUIRED', reason: 'no_display' });
    const late = await signInWithMicrosoft({ aadTenantId: TENANT, clientId: 'c', scope: 's', exchange, opener: { open: () => true }, timeoutMs: 50 });
    expect(isErr(late) && late.error).toMatchObject({ code: 'SIGN_IN_REQUIRED', reason: 'timeout' });
  });
});
