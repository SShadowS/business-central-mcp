import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { err, type Result } from '../../../core/result.js';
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

/**
 * Sign in on Microsoft's own page: the authorization code flow with PKCE in the user's default
 * browser, redirected to a loopback listener (`http://localhost:<port>`; Entra accepts any port
 * for a `http://localhost` redirect URI on a public client). The browser keeps its own Microsoft
 * sign-in, so an existing session, MFA, passkeys and Conditional Access are handled by Microsoft,
 * and no password reaches this process.
 *
 * The browser is opened on a one-time loopback URL that redirects to Microsoft, never on the
 * authorize URL itself: `PlatformBrowserOpener` runs `cmd /c start` on Windows, and cmd ends the
 * command at the first `&` of an unquoted URL.
 *
 * Errors match the password login window: `SignInRequiredError` reason `no_display` when no
 * browser could be opened, `timeout` when the user did not finish, `bind_failed` when the
 * listener could not start; `AuthenticationError` when Entra or the token endpoint refused
 * (`nonRetryable`: a retry would open another browser window).
 */
export async function signInWithMicrosoft(
  opts: AuthCodeLoginOptions,
): Promise<Result<TokenSet, AuthenticationError | SignInRequiredError>> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));
  const startPath = `/start/${b64url(randomBytes(16))}`;
  let authorize = '';

  let finish!: (r: { code?: string; error?: string }) => void;
  const answered = new Promise<{ code?: string; error?: string }>((resolve) => { finish = resolve; });
  const server: Server = createServer((req, res) => {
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
    const code = url.searchParams.get('code') ?? undefined;
    const error = url.searchParams.get('error');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(code ? DONE_PAGE : FAILED_PAGE);
    finish(code ? { code } : { error: `${error ?? 'no_code'}: ${url.searchParams.get('error_description') ?? ''}`.trim() });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
  } catch {
    return err(new SignInRequiredError('Could not start the local sign-in listener.', { openedWindow: false, reason: 'bind_failed' }));
  }

  try {
    const { port } = server.address() as AddressInfo;
    const redirectUri = `http://localhost:${port}`;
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
    if (!opts.opener.open(`http://127.0.0.1:${port}${startPath}`)) {
      return err(new SignInRequiredError(
        'A browser is required to sign in to Business Central Online with Microsoft.',
        { openedWindow: false, reason: 'no_display' },
      ));
    }

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS); });
    const outcome = await Promise.race([answered, timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      return err(new SignInRequiredError('Sign-in timed out.', { openedWindow: true, reason: 'timeout' }));
    }
    if (!outcome.code) {
      return err(new AuthenticationError(`Microsoft sign-in failed: ${redactString(outcome.error ?? '')}`, { nonRetryable: true }));
    }
    const tokens = await opts.exchange(outcome.code, verifier, redirectUri);
    return tokens.ok ? tokens : err(new AuthenticationError(tokens.error.message, { ...tokens.error.context, nonRetryable: true }));
  } finally {
    server.close();
  }
}
