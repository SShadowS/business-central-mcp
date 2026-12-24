import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { EstsLoginClient } from '../../src/connection/auth/saas/ests-login.js';
import { CookieJar } from '../../src/connection/auth/saas/cookie-jar.js';
import { isErr, isOk } from '../../src/core/result.js';
import type { Logger } from '../../src/core/logger.js';
import type { EstsStatus } from '../../src/connection/auth/saas/ests-types.js';
import { OtpGate, type CodeInput } from '../../src/connection/auth/saas/otp-gate.js';

const TENANT = '7bcb54ae-6d5e-43c7-9402-928aed68ad00';
const PORTAL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
const AUTHORIZE = `https://login.microsoftonline.com/${TENANT}/oauth2/authorize`;
const LOGIN = `https://login.microsoftonline.com/${TENANT}/login`;
const GCT = 'https://login.microsoftonline.com/common/GetCredentialType?mkt=en-US';
const BEGIN = 'https://login.microsoftonline.com/common/SAS/BeginAuth';
const END = 'https://login.microsoftonline.com/common/SAS/EndAuth';
const PROCESS = 'https://login.microsoftonline.com/common/SAS/ProcessAuth';
const REMOTE = 'https://businesscentral.dynamics.com/remote-sign-in';
const PASSWORD = 's3cretPASS';

function $config(over: Record<string, unknown> = {}): string {
  return `$Config=${JSON.stringify({
    sFT: 'ft',
    sCtx: 'ctx',
    canary: 'can',
    urlPost: `/${TENANT}/login`,
    urlGetCredentialType: GCT,
    sTenantId: TENANT,
    pgid: 'ConvergedSignIn',
    ...over,
  })}`;
}

function kmsiHtml(): string {
  return $config({ pgid: 'KmsiInterrupt', urlPost: '/kmsi' });
}

function formPostHtml(): string {
  return `<form action="${REMOTE}"><input name="code" value="abc"><input name="state" value="st"></form>`;
}

interface Step {
  urlMatch: string;
  method?: string;
  status: number;
  location?: string;
  setCookie?: string[];
  body?: string;
  onCall?: (url: string, init?: RequestInit) => void;
}

function scriptedFetch(steps: Step[]): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const step = steps[i++];
    if (!step) throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${url}`);
    if (!url.includes(step.urlMatch)) {
      throw new Error(`fetch #${i} expected url to include ${step.urlMatch}, got ${url}`);
    }
    if (step.method && (init?.method ?? 'GET').toUpperCase() !== step.method) {
      throw new Error(`fetch #${i} expected ${step.method}, got ${init?.method}`);
    }
    step.onCall?.(url, init);
    const headers = new Headers();
    if (step.location) headers.set('location', step.location);
    for (const c of step.setCookie ?? []) headers.append('set-cookie', c);
    return new Response(step.body ?? '', { status: step.status, headers });
  }) as typeof fetch;
}

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const push = (msg: string, ctx?: Record<string, unknown>) => {
    lines.push(msg);
    if (ctx) lines.push(JSON.stringify(ctx));
  };
  return {
    lines,
    logger: {
      info: push,
      warn: push,
      error: push,
      debug: (_ch, msg, ctx) => push(msg, ctx),
    },
  };
}

function client(
  fetchFn: typeof fetch,
  opts?: { sleep?: (ms: number) => Promise<void>; now?: () => number; onStatus?: (s: EstsStatus) => void },
) {
  const jar = new CookieJar();
  const cap = capturingLogger();
  const statuses: EstsStatus[] = [];
  const ests = new EstsLoginClient(
    fetchFn,
    jar,
    cap.logger,
    (s) => {
      statuses.push(s);
      opts?.onStatus?.(s);
    },
    opts?.sleep ?? (async () => undefined),
    opts?.now,
  );
  return { ests, jar, cap, statuses };
}

/** A window whose user types these codes in turn. */
function answers(...codes: string[]): CodeInput {
  return {
    wait: async () => {
      const next = codes.shift();
      if (!next) throw new Error('no more answers');
      return next;
    },
    reset: () => undefined,
  };
}

const happyAfterPassword: Step[] = [
  { urlMatch: 'login.microsoftonline.com', method: 'POST', status: 200, body: kmsiHtml() },
  { urlMatch: '/kmsi', method: 'POST', status: 200, body: formPostHtml() },
  {
    urlMatch: 'remote-sign-in',
    method: 'POST',
    status: 302,
    location: PORTAL,
    setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
  },
  { urlMatch: PORTAL, status: 200, body: '<html>ok</html>' },
];

describe('EstsLoginClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('happy path: portal → authorize → password → KMSI → form_post → .auth', async () => {
    const fetchFn = scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      ...happyAfterPassword,
    ]);
    const { ests, jar } = client(fetchFn);
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  // #67: a retry in the same LoginWindow reuses the jar, which already holds an
  // ESTS session from the failed attempt, so authorize answers the form_post to
  // /remote-sign-in instead of the login page. No password is sent.
  it('completes sign-in when authorize answers the form_post (existing ESTS session)', async () => {
    const fetchFn = scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ]);
    const { ests, jar } = client(fetchFn);
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('MFA number matching: BeginAuth entropy then EndAuth success', async () => {
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success', Entropy: 42, CorrelationId: 'corr' }) },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: false, ResultValue: 'PendingAuthentication' }) },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar, statuses } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
    expect(statuses.some((s) => s.entropy === '42')).toBe(true);
  });

  it('MFA push surfaces a failed BeginAuth instead of polling EndAuth', async () => {
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
        }),
      },
      {
        urlMatch: 'BeginAuth',
        method: 'POST',
        status: 200,
        body: JSON.stringify({
          Success: false,
          ResultValue: 'AuthMethodFailed',
          Message: 'Authentication method is temporarily unavailable',
        }),
      },
      // No EndAuth steps: a failed BeginAuth must not be polled.
    ];
    let now = 0;
    const { ests } = client(scriptedFetch(steps), {
      sleep: async (ms) => { now += ms; },
      now: () => now,
    });
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.message).toContain('BeginAuth');
      expect(result.error.message).toContain('temporarily unavailable');
    }
  });

  it('MFA push retries BeginAuth once on Retry:true instead of polling a session that never began', async () => {
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      // A throttled BeginAuth (Retry:true) carries no CorrelationId — polling
      // EndAuth against it would use an undefined SessionId for 90s. The
      // client must re-run BeginAuth itself.
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: false, Retry: true }) },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success', CorrelationId: 'corr' }) },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('MFA push treats BeginAuth PendingAuthentication as in-progress and keeps polling', async () => {
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: false, ResultValue: 'PendingAuthentication', CorrelationId: 'corr' }) },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('MFA push reports a sustained BeginAuth throttle as throttled, not "unknown error"', async () => {
    const throttled = JSON.stringify({ Success: false, Retry: true });
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: throttled },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: throttled },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: throttled },
    ];
    const { ests } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.message).toMatch(/throttl/i);
      // A throttle clears in seconds; it must stay retryable, not dead-end
      // the sign-in as a terminal auth failure.
      expect(result.error.context?.nonRetryable).not.toBe(true);
    }
  });

  it('MFA push proceeds to EndAuth polling when BeginAuth carries a CorrelationId, whatever the ResultValue', async () => {
    // ESTS's ResultValue vocabulary is large and undocumented; a present
    // CorrelationId means the auth session began, so polling must judge it.
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: false, ResultValue: 'AwaitingAuthentication', CorrelationId: 'corr' }) },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('TOTP sign-in proceeds to the code prompt even when BeginAuth stays throttled', async () => {
    // The OTP EndAuth body carries no SessionId, so a failed/throttled
    // BeginAuth must not dead-end the flow — the code prompt plus EndAuth can
    // still complete it, exactly as the pre-gate flow did.
    const throttled = JSON.stringify({ Success: false, Retry: true });
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppOTP' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      // A single BeginAuth for OTP — the throttle-retry loop is push-only,
      // since only the push branch consumes BeginAuth's outcome.
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: throttled },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar } = client(scriptedFetch(steps));
    const result = await ests.login({
      username: 'u@t.com',
      password: PASSWORD,
      portalUrl: PORTAL,
      codeInput: answers('123456'),
    });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('MFA push tolerates a non-JSON BeginAuth body and still completes via EndAuth', async () => {
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: '<html>proxy error</html>' },
      { urlMatch: 'EndAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, ResultValue: 'Success' }) },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests, jar } = client(scriptedFetch(steps));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(jar.hasPortalAuth()).toBe(true);
  });

  it('MFA timeout after 90s of fake time', async () => {
    let now = 0;
    const pending = JSON.stringify({ Success: false, ResultValue: 'PendingAuthentication' });
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true, Entropy: 1 }) },
    ];
    for (let i = 0; i < 50; i++) {
      steps.push({ urlMatch: 'EndAuth', method: 'POST', status: 200, body: pending });
    }
    const { ests } = client(scriptedFetch(steps), {
      sleep: async (ms) => { now += ms; },
      now: () => now,
    });
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) expect(result.error.message).toMatch(/timed out/i);
  });

  it('a network failure mid-sign-in stays retryable, not a terminal auth failure', async () => {
    const fetchFn = (async () => { throw new TypeError('fetch failed: ECONNRESET'); }) as unknown as typeof fetch;
    const { ests } = client(fetchFn);
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.message).toContain('ECONNRESET');
      expect(result.error.context?.nonRetryable).not.toBe(true);
    }
  });

  it('returns Entra sErrTxt and never includes the password', async () => {
    const { ests, cap } = client(scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({ sErrTxt: 'Your account or password is incorrect.' }),
      },
    ]));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.message).toContain('incorrect');
      expect(result.error.message).not.toContain(PASSWORD);
    }
    expect(cap.lines.join('\n')).not.toContain(PASSWORD);
  });

  it('sends passwd in the ESTS body and redacts it from the logger', async () => {
    let loginBody = '';
    const { ests, cap } = client(scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: kmsiHtml(),
        onCall: (_url, init) => { loginBody = String(init?.body ?? ''); },
      },
      { urlMatch: '/kmsi', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ]));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isOk(result)).toBe(true);
    expect(loginBody).toContain(`passwd=${encodeURIComponent(PASSWORD)}`);
    expect(cap.lines.join('\n')).not.toContain(PASSWORD);
  });

  it('errors when still on ESTS after drain', async () => {
    const { ests } = client(scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      { urlMatch: LOGIN, method: 'POST', status: 200, body: $config({ pgid: 'ConvergedSignIn' }) },
    ]));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) expect(result.error.message).toMatch(/still on Entra|ConvergedSignIn/i);
  });

  it('errors when redirect hops exceed the cap', async () => {
    const hops: Step[] = [{ urlMatch: PORTAL, status: 302, location: `${AUTHORIZE}?n=0` }];
    for (let i = 0; i < 10; i++) {
      hops.push({ urlMatch: 'login.microsoftonline.com', status: 302, location: `${AUTHORIZE}?n=${i + 1}` });
    }
    const { ests } = client(scriptedFetch(hops));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) expect(result.error.message).toMatch(/redirect/i);
  });

  it('TOTP uses codeInput and never reads BC_MFA_CODE', async () => {
    const envSpy = vi.spyOn(process, 'env', 'get');
    let endBody = '';
    const steps: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppOTP' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true }) },
      {
        urlMatch: 'EndAuth',
        method: 'POST',
        status: 200,
        body: JSON.stringify({ Success: true, ResultValue: 'Success' }),
        onCall: (_url, init) => { endBody = String(init?.body ?? ''); },
      },
      { urlMatch: 'ProcessAuth', method: 'POST', status: 200, body: formPostHtml() },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const { ests } = client(scriptedFetch(steps));
    const result = await ests.login({
      username: 'u@t.com',
      password: PASSWORD,
      portalUrl: PORTAL,
      codeInput: answers('123456'),
    });
    expect(isOk(result)).toBe(true);
    expect(endBody).toContain('123456');
    expect(envSpy).not.toHaveBeenCalled();
    envSpy.mockRestore();
  });

  it('TOTP without codeInput returns AuthenticationError', async () => {
    const { ests } = client(scriptedFetch([
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppOTP' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
        }),
      },
      { urlMatch: 'BeginAuth', method: 'POST', status: 200, body: JSON.stringify({ Success: true }) },
    ]));
    const result = await ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) expect(result.error.message).toMatch(/codeInput/i);
  });

  describe('account with both push and code', () => {
    const json = (body: Record<string, unknown>) => JSON.stringify(body);
    const toMfa: Step[] = [
      { urlMatch: PORTAL, status: 302, location: AUTHORIZE },
      { urlMatch: AUTHORIZE, status: 200, body: $config() },
      { urlMatch: 'GetCredentialType', method: 'POST', status: 200, body: '{}' },
      {
        urlMatch: LOGIN,
        method: 'POST',
        status: 200,
        body: $config({
          pgid: 'ConvergedTFA',
          arrUserProofs: [{ authMethodId: 'PhoneAppNotification', isDefault: true }, { authMethodId: 'PhoneAppOTP' }],
          urlBeginAuth: BEGIN,
          urlEndAuth: END,
          urlPost: PROCESS,
        }),
      },
    ];
    const toPushOnly: Step[] = [
      ...toMfa.slice(0, 3),
      { ...toMfa[3]!, body: toMfa[3]!.body!.replace(',{"authMethodId":"PhoneAppOTP"}', '') },
    ];
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    let processBody = new URLSearchParams();
    const sas = (urlMatch: string, body: Record<string, unknown>, onCall?: () => void): Step => ({
      urlMatch,
      method: 'POST',
      status: 200,
      body: json(body),
      onCall: (url, init) => {
        sent.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        onCall?.();
      },
    });
    const finish: Step[] = [
      {
        urlMatch: 'ProcessAuth',
        method: 'POST',
        status: 200,
        body: formPostHtml(),
        onCall: (_url, init) => { processBody = new URLSearchParams(String(init?.body)); },
      },
      {
        urlMatch: 'remote-sign-in',
        method: 'POST',
        status: 302,
        location: PORTAL,
        setCookie: [`${TENANT}.auth=ok; Path=/; Secure`],
      },
      { urlMatch: PORTAL, status: 200, body: 'ok' },
    ];
    const login = (ests: EstsLoginClient, codeInput: CodeInput) =>
      ests.login({ username: 'u@t.com', password: PASSWORD, portalUrl: PORTAL, codeInput });
    const methods = () => sent.map((c) => `${String(c.body['Method'])}:${String(c.body['AuthMethodId'])}`);

    beforeEach(() => { sent.length = 0; });

    const push = (body: Record<string, unknown> = {}) =>
      sas('BeginAuth', { Success: true, Entropy: 42, CorrelationId: 'corr', FlowToken: 'ft2', ...body });
    const pending = (onCall?: () => void) =>
      sas('EndAuth', { Success: false, ResultValue: 'PendingAuthentication', FlowToken: 'ft3' }, onCall);

    it('sends the push by itself, and approving it ends the code wait', async () => {
      const gate = new OtpGate();
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa, push(), pending(), sas('EndAuth', { Success: true, ResultValue: 'Success' }), ...finish,
      ]));
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(methods()).toEqual(['BeginAuth:PhoneAppNotification', 'EndAuth:PhoneAppNotification', 'EndAuth:PhoneAppNotification']);
      expect(processBody.get('mfaAuthMethod')).toBe('PhoneAppNotification');
      expect(statuses.find((s) => s.pushWaiting)).toMatchObject({ entropy: '42', codeInput: true });
      expect(gate.provide('123456')).toBe(false);
    });

    it('a code typed while the push waits stops the polling and signs in on its own session', async () => {
      const gate = new OtpGate();
      const { ests, statuses, cap } = client(scriptedFetch([
        ...toMfa,
        push(),
        pending(() => { expect(gate.provide('654321')).toBe(true); }),
        sas('BeginAuth', { Success: true, SessionId: 'sess2', CorrelationId: 'corr2', Ctx: 'ctx4' }),
        sas('EndAuth', { Success: true, ResultValue: 'Success', FlowToken: 'ft5' }),
        ...finish,
      ]));
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(methods().slice(2)).toEqual(['BeginAuth:PhoneAppOTP', 'EndAuth:PhoneAppOTP']);
      expect(sent[2]!.body['flowToken']).toBe('ft3');
      expect(sent[3]!.body).toMatchObject({ SessionId: 'sess2', AdditionalAuthData: '654321', ctx: 'ctx4' });
      expect(processBody.get('mfaAuthMethod')).toBe('PhoneAppOTP');
      expect(processBody.get('flowToken')).toBe('ft5');
      expect(cap.lines.join('\n') + JSON.stringify(statuses)).not.toContain('654321');
    });

    it.each([
      ['denied', [push(), sas('EndAuth', { Success: false, ResultValue: 'PhoneAppDenied' })], /not approved \(PhoneAppDenied\)/],
      ['not sent', [sas('BeginAuth', { Success: false, ResultValue: 'AuthMethodFailed' })], /could not be sent/],
    ])('a push that was %s leaves the code field open', async (_name, steps, text) => {
      const gate = new OtpGate();
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa, ...steps, sas('BeginAuth', { Success: true, SessionId: 's' }), sas('EndAuth', { Success: true }), ...finish,
      ]), { onStatus: (s) => { if (s.codeInput && !s.pushWaiting) gate.provide('123456'); } });
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(statuses.some((s) => s.codeInput && text.test(s.codeError ?? ''))).toBe(true);
    });

    it.each([
      ['its SessionId', { SessionId: 'sess', CorrelationId: 'corr' }, 'sess'],
      ['its CorrelationId when it has no SessionId', { CorrelationId: 'corr' }, 'corr'],
    ])('polls the push with %s', async (_name, ids, expected) => {
      const { ests } = client(scriptedFetch([
        ...toMfa, sas('BeginAuth', { Success: true, Entropy: 42, ...ids }), sas('EndAuth', { Success: true, ResultValue: 'Success' }), ...finish,
      ]));
      expect(isOk(await login(ests, new OtpGate()))).toBe(true);
      expect(sent[1]!.body['SessionId']).toBe(expected);
    });

    it('takes a code typed after the push ended, while the code challenge is still being started', async () => {
      const gate = new OtpGate();
      const { ests } = client(scriptedFetch([
        ...toMfa,
        push(),
        sas('EndAuth', { Success: false, ResultValue: 'PhoneAppDenied' }),
        sas('BeginAuth', { Success: true, SessionId: 's' }, () => { expect(gate.provide('123456')).toBe(true); }),
        sas('EndAuth', { Success: true }),
        ...finish,
      ]));
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(sent.at(-1)!.body).toMatchObject({ SessionId: 's', AdditionalAuthData: '123456' });
    });

    it('closing the window ends a waiting push at once', async () => {
      const gate = new OtpGate();
      const { ests } = client(scriptedFetch([...toMfa, push()]), {
        sleep: () => new Promise(() => undefined),
        onStatus: (s) => { if (s.pushWaiting) gate.reset(); },
      });
      const result = await login(ests, gate);
      expect(isErr(result) && result.error.message).toBe('OTP cancelled');
    });

    it.each([
      ['OathCodeIncorrect', /mistyped or expired/],
      ['PhoneAppOtpAuthFailedDuplicateCodeEntered', /already used/],
    ])('%s asks for another code on the same challenge', async (ResultValue, text) => {
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa,
        push(),
        sas('BeginAuth', { Success: true, SessionId: 'sess' }),
        sas('EndAuth', { Success: false, ResultValue, ErrCode: 500121, Retry: false, FlowToken: 'ft9' }),
        sas('EndAuth', { Success: true, ResultValue: 'Success' }),
        ...finish,
      ]));
      const input = answers('111111', '222222');
      expect(isOk(await login(ests, input))).toBe(true);
      expect(statuses.some((s) => s.codeInput && text.test(s.codeError ?? ''))).toBe(true);
      expect(sent[3]!.body).toMatchObject({ SessionId: 'sess', AdditionalAuthData: '222222', flowToken: 'ft9' });
    });

    it('stops after three refused codes, and at once on any other refusal', async () => {
      const refused = sas('EndAuth', { Success: false, ResultValue: 'OathCodeIncorrect' });
      const code = '111111';
      const three = client(scriptedFetch([...toMfa, push(), sas('BeginAuth', { Success: true }), refused, refused, refused]));
      const r3 = await login(three.ests, answers(code, code, code, code));
      expect(isErr(r3) && r3.error.message).toMatch(/3 codes in a row/);
      const other = client(scriptedFetch([
        ...toMfa, push(), sas('BeginAuth', { Success: true }), sas('EndAuth', { Success: false, ResultValue: 'InvalidSession' }),
      ]));
      const r1 = await login(other.ests, answers(code, code));
      expect(isErr(r1) && r1.error.message).toBe('MFA rejected: InvalidSession');
    });

    const netFail = (urlMatch: string): Step => ({
      urlMatch,
      status: 200,
      onCall: () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); },
    });

    it('one failed poll does not end the wait for the push', async () => {
      const { ests } = client(scriptedFetch([
        ...toMfa, push(), netFail('EndAuth'), pending(), netFail('EndAuth'),
        sas('EndAuth', { Success: true, ResultValue: 'Success' }), ...finish,
      ]));
      expect(isOk(await login(ests, new OtpGate()))).toBe(true);
    });

    it('polls that fail until the deadline report the network error, retryable', async () => {
      let now = 0;
      const { ests } = client(scriptedFetch([...toPushOnly, push(), ...Array.from({ length: 45 }, () => netFail('EndAuth'))]), {
        sleep: async (ms) => { now += ms; },
        now: () => now,
      });
      const result = await login(ests, new OtpGate());
      expect(isErr(result) && result.error.message).toBe('SaaS request failed: fetch failed (ECONNRESET)');
      expect(isErr(result) && result.error.context?.nonRetryable).not.toBe(true);
    });

    it.each([
      ['pending', () => pending()],
      ['failing', () => netFail('EndAuth')],
    ])('a push nobody answered leaves the code field open (last poll %s)', async (_name, poll) => {
      let now = 0;
      const gate = new OtpGate();
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa, push(), ...Array.from({ length: 45 }, poll),
        sas('BeginAuth', { Success: true, SessionId: 's' }), sas('EndAuth', { Success: true }), ...finish,
      ]), {
        sleep: async (ms) => { now += ms; },
        now: () => now,
        onStatus: (s) => { if (s.codeInput && !s.pushWaiting) gate.provide('123456'); },
      });
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(statuses.some((s) => s.codeInput && /not approved in time/.test(s.codeError ?? ''))).toBe(true);
    });

    // Live BC Online, 2026-12-23: no push goes out and no poll ever succeeds.
    const duplicate = sas('BeginAuth', {
      Success: false, ResultValue: 'UserAuthFailedDuplicateRequest', ErrCode: 500121, Entropy: 0, CorrelationId: 'corr',
    });

    it('a push refused because an earlier request is open asks for a code at once', async () => {
      const gate = new OtpGate();
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa, duplicate, sas('BeginAuth', { Success: true, SessionId: 's' }), sas('EndAuth', { Success: true }), ...finish,
      ]), { onStatus: (s) => { if (s.codeInput) gate.provide('123456'); } });
      expect(isOk(await login(ests, gate))).toBe(true);
      expect(statuses.some((s) => s.pushWaiting)).toBe(false);
      expect(statuses.find((s) => s.codeInput)?.codeError).toMatch(/sent no request to the phone.*Enter a code/);
    });

    it('the same refusal on an account with only push says to try again', async () => {
      const { ests } = client(scriptedFetch([...toPushOnly, duplicate]));
      const result = await login(ests, new OtpGate());
      expect(isErr(result) && result.error.message).toMatch(/sent no request to the phone.*sign in again/);
      expect(isErr(result) && result.error.context?.nonRetryable).not.toBe(true);
    });

    it('does not show 0 as a number to pick', async () => {
      const { ests, statuses } = client(scriptedFetch([
        ...toMfa, push({ Entropy: 0 }), sas('EndAuth', { Success: true, ResultValue: 'Success' }), ...finish,
      ]));
      expect(isOk(await login(ests, new OtpGate()))).toBe(true);
      const waiting = statuses.find((s) => s.pushWaiting);
      expect(waiting?.entropy).toBeUndefined();
      expect(waiting?.message).toBe('Approve the sign-in in Microsoft Authenticator');
    });

    it('says what to do in the browser when Microsoft wants a sign-in method registered', async () => {
      const { ests } = client(scriptedFetch([
        ...toMfa,
        push(),
        sas('EndAuth', { Success: true, ResultValue: 'Success' }),
        {
          urlMatch: 'ProcessAuth',
          method: 'POST',
          status: 200,
          body: $config({
            pgid: 'ConvergedProofUpRedirect',
            urlSkipMfaRegistration: `https://login.microsoftonline.com/${TENANT}/resume?skipmfaregistration=1`,
            fIsRegistrationCampaignInterruptWithAttempts: true,
            iRemainingAttemptsToSkipMfaRegistration: 0,
          }),
        },
        // Nothing more is sent: the prompt is the user's to answer.
      ]));
      const result = await login(ests, new OtpGate());
      expect(isErr(result) && result.error.message).toMatch(/set up a sign-in method.*Skip for now/);
    });
  });
});
