import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { LoginWindow } from '../../src/connection/auth/saas/login-window.js';
import { CookieJar } from '../../src/connection/auth/saas/cookie-jar.js';
import { FileCookieStore, saasCookieStorePath } from '../../src/connection/auth/saas/cookie-store.js';
import { ClientElicitationPort } from '../../src/mcp/elicitation-port.js';
import { err, isErr, isOk, ok } from '../../src/core/result.js';
import { AuthenticationError, SignInRequiredError, UrlElicitationRequiredError } from '../../src/core/errors.js';
import { createNullLogger } from '../../src/core/logger.js';

const TENANT = '7bcb54ae-6d5e-43c7-9402-928aed68ad00';
const PORTAL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;

describe('LoginWindow', () => {
  const windows: LoginWindow[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(windows.splice(0).map((w) => w.close()));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeWindow(opts: {
    open: boolean | ((url: string) => boolean);
    urlElicitation?: boolean;
    passwordEcho?: string;
  }): LoginWindow {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-win-'));
    dirs.push(dir);
    const elicitation = new ClientElicitationPort();
    elicitation.url = opts.urlElicitation === true;
    const window = new LoginWindow({
      opener: {
        open: typeof opts.open === 'function' ? opts.open : () => opts.open === true,
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      usernamePrefill: '<img src=x onerror=alert(1)>',
      timeoutMs: 8_000,
      closeDelayMs: 100,
      elicitation,
      logger: createNullLogger(),
      loginFn: async () => ok(undefined),
    });
    windows.push(window);
    return window;
  }

  it('run() opens http://127.0.0.1:{port}/?k= and binds 127.0.0.1', async () => {
    let opened = '';
    const window = makeWindow({
      open: (url) => {
        opened = url;
        return true;
      },
    });
    const runP = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?k=/));
    expect(window.boundAddress()).toBe('127.0.0.1');
    const href = new URL(opened);
    const k = href.search;
    const page = await fetch(href);
    const html = await page.text();
    expect(html).toContain('Sign in to Business Central');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');

    const noK = await fetch(`http://127.0.0.1:${window.boundPort()}/status`);
    expect(noK.status).toBe(404);

    const status = await fetch(`http://127.0.0.1:${window.boundPort()}/status${k}`);
    const body = await status.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('password');
    expect(JSON.stringify(body)).not.toContain('s3cret');

    const login = await fetch(`http://127.0.0.1:${window.boundPort()}/login${k}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 's3cretPASS' }),
    });
    expect(login.status).toBe(202);
    const loginText = await login.text();
    expect(loginText).toBe(JSON.stringify({ ok: true }));
    expect(loginText).not.toContain('s3cretPASS');

    const statusAfter = await fetch(`http://127.0.0.1:${window.boundPort()}/status${k}`);
    const afterText = await statusAfter.text();
    expect(afterText).not.toContain('s3cretPASS');

    const result = await runP;
    expect(isOk(result)).toBe(true);
  });

  it('opener false without elicitation is SignInRequiredError and does not include http://', async () => {
    const window = makeWindow({ open: false });
    const result = await window.run();
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error).toBeInstanceOf(SignInRequiredError);
      expect(result.error.code).toBe('SIGN_IN_REQUIRED');
      expect((result.error as SignInRequiredError).reason).toBe('no_display');
      expect(result.error.message).not.toContain('http://');
    }
  });

  it('opener false with elicitation.url returns UrlElicitationRequiredError; second run does not rebind', async () => {
    const window = makeWindow({ open: false, urlElicitation: true });
    const first = await window.run();
    expect(isErr(first)).toBe(true);
    if (isErr(first)) {
      expect(first.error).toBeInstanceOf(UrlElicitationRequiredError);
      expect(first.error.code).toBe('URL_ELICITATION_REQUIRED');
      const elic = first.error as UrlElicitationRequiredError;
      expect(elic.elicitations[0]?.mode).toBe('url');
      expect(elic.elicitations[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?k=/);
    }
    const port = window.boundPort();
    const secondP = window.run();
    expect(window.boundPort()).toBe(port);
    const href = new URL(window.currentHref());
    await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    const second = await secondP;
    expect(isOk(second)).toBe(true);
  });

  it('loginFn mutates the injected jar (shared with the provider)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-jar-'));
    dirs.push(dir);
    const jar = new CookieJar();
    let opened = '';
    const window = new LoginWindow({
      opener: {
        open: (url) => {
          opened = url;
          return true;
        },
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 100,
      logger: createNullLogger(),
      jar,
      loginFn: async () => {
        jar.load([{
          name: `${TENANT}.auth`,
          value: 'from-login',
          domain: 'businesscentral.dynamics.com',
          path: '/',
          secure: true,
        }]);
        return ok(undefined);
      },
    });
    windows.push(window);
    const runP = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    const href = new URL(opened);
    await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(isOk(await runP)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('close() during loginFn does not let a late success finish a later run()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-stale-'));
    dirs.push(dir);
    const store = new FileCookieStore(saasCookieStorePath(dir));
    const jar = new CookieJar();
    let releaseLogin!: (value: ReturnType<typeof ok<undefined>>) => void;
    let loginStarted!: () => void;
    const started = new Promise<void>((resolve) => { loginStarted = resolve; });
    let loginCalls = 0;
    let opened = '';
    const window = new LoginWindow({
      opener: {
        open: (url) => {
          opened = url;
          return true;
        },
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 8_000,
      logger: createNullLogger(),
      jar,
      store,
      loginFn: () => {
        loginCalls += 1;
        if (loginCalls === 1) {
          loginStarted();
          return new Promise((resolve) => { releaseLogin = resolve; });
        }
        return Promise.resolve(ok(undefined));
      },
    });
    windows.push(window);

    const first = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    const href = new URL(opened);
    const login = await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(login.status).toBe(202);
    await started;
    await window.close();

    opened = '';
    const second = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    releaseLogin(ok(undefined));

    const raced = await Promise.race([
      second.then((result) => ({ kind: 'done' as const, result })),
      new Promise<{ kind: 'pending' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'pending' }), 80);
      }),
    ]);
    expect(raced.kind).toBe('pending');
    expect(existsSync(saasCookieStorePath(dir))).toBe(false);

    const href2 = new URL(opened);
    await fetch(`${href2.origin}/login${href2.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(isOk(await second)).toBe(true);
    void first;
  });

  it('bind failure returns err (not throw) and a later run() re-attempts the bind', async () => {
    const { createServer } = await import('node:http');
    const { EventEmitter } = await import('node:events');
    let binds = 0;
    const failingOnce: typeof createServer = ((...args: Parameters<typeof createServer>) => {
      binds += 1;
      if (binds > 1) return createServer(...args);
      const fake = new EventEmitter() as ReturnType<typeof createServer>;
      fake.listen = ((..._a: unknown[]) => {
        setImmediate(() => fake.emit('error', new Error('listen EACCES 127.0.0.1')));
        return fake;
      }) as typeof fake.listen;
      fake.close = ((cb?: (err?: Error) => void) => { cb?.(); return fake; }) as typeof fake.close;
      fake.address = () => null;
      return fake;
    }) as typeof createServer;

    const dir = mkdtempSync(join(tmpdir(), 'bc-login-bind-'));
    dirs.push(dir);
    let opened = '';
    const window = new LoginWindow({
      opener: {
        open: (url) => {
          opened = url;
          return true;
        },
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 100,
      logger: createNullLogger(),
      createServerFn: failingOnce,
      loginFn: async () => ok(undefined),
    });
    windows.push(window);

    const first = await window.run();
    expect(isErr(first)).toBe(true);
    if (isErr(first)) {
      expect(first.error).toBeInstanceOf(SignInRequiredError);
      expect((first.error as SignInRequiredError).reason).toBe('bind_failed');
      expect((first.error as SignInRequiredError).openedWindow).toBe(false);
    }
    expect(opened).toBe('');

    // The failed bind must not poison the singleton: the next run() rebinds
    // for real and completes a sign-in.
    const secondP = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?k=/));
    const href = new URL(opened);
    await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(isOk(await secondP)).toBe(true);
  });

  it('after success the server waits for the page to poll phase done, then closes', async () => {
    // A background tab's throttled poll loop can miss a fixed 1.5s close
    // window entirely — the page then froze on the MFA panel forever.
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-ack-'));
    dirs.push(dir);
    let opened = '';
    const window = new LoginWindow({
      opener: {
        open: (url) => {
          opened = url;
          return true;
        },
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 50,
      logger: createNullLogger(),
      loginFn: async () => ok(undefined),
    });
    windows.push(window);

    const runP = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    const href = new URL(opened);
    await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(isOk(await runP)).toBe(true);

    // Well past closeDelayMs with no page poll: server must still be up so a
    // throttled page can catch phase 'done'.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const status = await fetch(`${href.origin}/status${href.search}`);
    expect((await status.json() as { phase: string }).phase).toBe('done');

    // The served 'done' is the ack — now the server may close (closeDelayMs).
    await vi.waitFor(async () => {
      let alive = true;
      try {
        await fetch(`${href.origin}/status${href.search}`);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }, { timeout: 3_000 });
  });

  it('login page shows progress for signing-in/finishing and survives a vanished server', async () => {
    let opened = '';
    const window = makeWindow({
      open: (url) => {
        opened = url;
        return true;
      },
    });
    void window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    const html = await (await fetch(opened)).text();
    // Progress panel replaces the form while the backend works, so the user
    // never sees a silent emptied password field.
    expect(html).toContain('id="busy"');
    // The poll loop must render the finishing phase and treat a dead server
    // after 'finishing' as success (the server only vanishes then on success).
    expect(html).toContain("'finishing'");
    expect(html).toContain('visibilitychange');
  });

  it('close() rejects an in-flight OTP wait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-otp-'));
    dirs.push(dir);
    let otpWait: Promise<unknown> | undefined;
    let opened = '';
    const window = new LoginWindow({
      opener: {
        open: (url) => {
          opened = url;
          return true;
        },
      },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 8_000,
      logger: createNullLogger(),
      loginFn: async ({ codeInput }) => {
        otpWait = codeInput!.wait();
        try {
          await otpWait;
          return ok(undefined);
        } catch {
          return err(new AuthenticationError('otp cancelled'));
        }
      },
    });
    windows.push(window);

    void window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:/));
    const href = new URL(opened);
    const login = await fetch(`${href.origin}/login${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u@t.com', password: 'x' }),
    });
    expect(login.status).toBe(202);
    await vi.waitFor(() => expect(otpWait).toBeDefined());
    await window.close();
    await expect(otpWait).rejects.toThrow();
  });

  it('refuses a code after a failed attempt that left its wait open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-mfa-'));
    dirs.push(dir);
    let opened = '';
    const window = new LoginWindow({
      opener: { open: (url) => { opened = url; return true; } },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      logger: createNullLogger(),
      loginFn: async ({ codeInput }) => {
        codeInput!.wait().catch(() => undefined);
        return err(new AuthenticationError('BeginAuth failed'));
      },
    });
    windows.push(window);
    void window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:/));
    const href = new URL(opened);
    const post = (path: string, body: unknown) => fetch(`${href.origin}${path}${href.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect((await post('/login', { username: 'u@t.com', password: 'x' })).status).toBe(202);
    await vi.waitFor(async () => {
      const status = await (await fetch(`${href.origin}/status${href.search}`)).json() as { phase: string };
      expect(status.phase).toBe('error');
    });
    expect((await post('/mfa-code', { code: '123456' })).status).toBe(409);
  });

  it('takes a code only while one is awaited, and says so otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bc-login-mfa-'));
    dirs.push(dir);
    let opened = '';
    const got: unknown[] = [];
    let release!: () => void;
    const window = new LoginWindow({
      opener: { open: (url) => { opened = url; return true; } },
      portalUrl: PORTAL,
      stateDir: dir,
      aadTenantId: TENANT,
      environmentName: 'DEV',
      timeoutMs: 8_000,
      closeDelayMs: 100,
      logger: createNullLogger(),
      loginFn: async ({ codeInput }) => {
        got.push(await codeInput!.wait());
        got.push(await codeInput!.wait());
        await new Promise<void>((resolve) => { release = resolve; });
        return ok(undefined);
      },
    });
    windows.push(window);
    const runP = window.run();
    await vi.waitFor(() => expect(opened).toMatch(/^http:/));
    const href = new URL(opened);
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${href.origin}${path}${href.search}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() as { message?: string } };
    };

    expect(await post('/mfa-code', { code: '123456' })).toMatchObject({ status: 409, body: { message: expect.stringContaining('not used') as string } });
    await post('/login', { username: 'u@t.com', password: 'x' });
    expect((await post('/mfa-code', { code: 'abc' })).status).toBe(400);
    expect((await post('/mfa-code', { code: '654321' })).status).toBe(202);
    expect((await post('/mfa-code', { code: '123 456' })).status).toBe(202);
    expect((await post('/mfa-code', { code: '123456' })).status).toBe(409);
    expect(got).toEqual(['654321', '123456']);
    release();
    expect(isOk(await runP)).toBe(true);
  });
});
