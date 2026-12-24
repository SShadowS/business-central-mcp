import { createServer, type RequestListener, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { err, ok, type Result } from '../../../core/result.js';
import { AuthenticationError, SignInRequiredError } from '../../../core/errors.js';
import type { BrowserOpener } from './browser-opener.js';
import type { TokenSet } from '../oauth-token-client.js';
import { redactString } from './redact.js';

export interface AuthCodeLoginOptions {
  aadTenantId: string;
  clientId: string;
  scope: string;
  opener: BrowserOpener;
  /** Exchanges the code for tokens (OAuthTokenClient.exchangeCode). */
  exchange: (code: string, verifier: string, redirectUri: string) => Promise<Result<TokenSet, AuthenticationError>>;
  timeoutMs?: number;
  /** Prefills the account on Microsoft's page. */
  loginHint?: string;
  /** Show Microsoft's account picker even when the browser is signed in to one account. */
  pickAccount?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

const DONE_PAGE = '<!doctype html><meta charset="utf-8"><title>Business Central</title>'
  + '<p style="font-family:sans-serif">Signed in to Business Central. You can close this tab.</p>';
const FAILED_PAGE = '<!doctype html><meta charset="utf-8"><title>Business Central</title>'
  + '<p style="font-family:sans-serif">Sign-in did not complete. Go back to your assistant for details.</p>';

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export type MicrosoftSignInResult = Result<TokenSet, AuthenticationError | SignInRequiredError>;

/** A sign-in that waits for the user at `url`. */
export interface PendingMicrosoftSignIn {
  /** Loopback URL with a random path that redirects to Microsoft until the sign-in ends; works only in a browser on this machine. */
  url: string;
  /** False when no browser could be opened: show `url` to the user, or cancel. */
  opened: boolean;
  /** Settles on the user's answer, the timeout, or cancel(). Never rejects. */
  result: Promise<MicrosoftSignInResult>;
  cancel(): void;
}

const noBrowser = (): SignInRequiredError => new SignInRequiredError(
  'A browser is required to sign in to Business Central Online with Microsoft.',
  { openedWindow: false, reason: 'no_display' },
);

/** Ports tried until one is free on both loopback addresses. */
const BIND_ATTEMPTS = 5;

function listen(handler: RequestListener, port: number, host: string): Promise<Server> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server); });
  });
}

/**
 * Listen on 127.0.0.1 and ::1 on one port. The redirect URI has to say `localhost` (Entra ignores
 * the port only for that host among those its portal accepts, and does not support `[::1]`), and
 * the browser may resolve it to either address. A machine without IPv6 gets 127.0.0.1 alone; a
 * port that something else holds on ::1 is not used, since the browser could send the code there.
 */
async function listenOnLoopback(handler: RequestListener): Promise<{ servers: Server[]; port: number }> {
  for (let attempt = 1; ; attempt++) {
    const v4 = await listen(handler, 0, '127.0.0.1');
    const { port } = v4.address() as AddressInfo;
    try {
      return { servers: [v4, await listen(handler, port, '::1')], port };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') return { servers: [v4], port };
      v4.close();
      if (attempt >= BIND_ATTEMPTS) throw e;
    }
  }
}

/**
 * Sign in on Microsoft's own page: the authorization code flow with PKCE in the user's default
 * browser, redirected to a loopback listener (`http://localhost:<port>`). The browser keeps its own
 * Microsoft sign-in, so an existing session, MFA, passkeys and Conditional Access are handled by
 * Microsoft, and no password reaches this process.
 *
 * The browser is opened on a loopback URL that redirects to Microsoft, never on the
 * authorize URL itself: `PlatformBrowserOpener` runs `cmd /c start` on Windows, and cmd ends the
 * command at the first `&` of an unquoted URL.
 *
 * Errors match the password login window: `SignInRequiredError` reason `timeout` when the user did
 * not finish, `no_display` when cancelled without a browser, `bind_failed` when the listener could
 * not start; `AuthenticationError` when Entra or the token endpoint refused (`nonRetryable`: a
 * retry would open another browser window).
 */
export async function startMicrosoftSignIn(
  opts: AuthCodeLoginOptions,
): Promise<Result<PendingMicrosoftSignIn, SignInRequiredError>> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));
  const startPath = `/start/${b64url(randomBytes(16))}`;
  let authorize = '';

  let finish!: (r: { code: string } | { error: AuthenticationError | SignInRequiredError }) => void;
  const answered = new Promise<Parameters<typeof finish>[0]>((resolve) => { finish = resolve; });
  const handler: RequestListener = (req, res) => {
    // One request per connection, so server.close() is not held up by the browser's keep-alive.
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.pathname === startPath) { res.writeHead(302, { Location: authorize }).end(); return; }
    // Ignore favicon and other requests that carry no answer.
    if (!url.searchParams.has('state')) { res.writeHead(404).end(); return; }
    if (url.searchParams.get('state') !== state) { res.writeHead(400).end(); return; }
    const code = url.searchParams.get('code');
    // The page waits for the code exchange, which can still fail.
    void result.then((r) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(r.ok ? DONE_PAGE : FAILED_PAGE);
    });
    if (code) { finish({ code }); return; }
    const reason = `${url.searchParams.get('error') ?? 'no_code'}: ${url.searchParams.get('error_description') ?? ''}`.trim();
    finish({ error: new AuthenticationError(`Microsoft sign-in failed: ${redactString(reason)}`, { nonRetryable: true }) });
  };

  let bound: { servers: Server[]; port: number };
  try {
    bound = await listenOnLoopback(handler);
  } catch {
    return err(new SignInRequiredError('Could not start the local sign-in listener.', { openedWindow: false, reason: 'bind_failed' }));
  }

  const redirectUri = `http://localhost:${bound.port}`;
  authorize = `https://login.microsoftonline.com/${encodeURIComponent(opts.aadTenantId)}/oauth2/v2.0/authorize?${new URLSearchParams({
    client_id: opts.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: opts.scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    ...(opts.pickAccount ? { prompt: 'select_account' } : opts.loginHint ? { login_hint: opts.loginHint } : {}),
  })}`;
  const url = `http://127.0.0.1:${bound.port}${startPath}`;
  const opened = opts.opener.open(url);

  const timer = setTimeout(
    () => finish({ error: new SignInRequiredError('Sign-in timed out.', { openedWindow: opened, reason: 'timeout' }) }),
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const result = (async (): Promise<MicrosoftSignInResult> => {
    const outcome = await answered;
    clearTimeout(timer);
    for (const server of bound.servers) server.close();
    if ('error' in outcome) return err(outcome.error);
    const tokens = await opts.exchange(outcome.code, verifier, redirectUri).catch(
      (e: unknown) => err(new AuthenticationError(`Token request failed: ${redactString(e instanceof Error ? e.message : String(e))}`)),
    );
    return tokens.ok ? tokens : err(new AuthenticationError(tokens.error.message, { ...tokens.error.context, nonRetryable: true }));
  })();
  return ok({ url, opened, result, cancel: () => finish({ error: noBrowser() }) });
}
