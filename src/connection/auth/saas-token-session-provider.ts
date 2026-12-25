import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { err, isErr, ok, type Result } from '../../core/result.js';
import {
  AuthenticationError,
  ConnectionError,
  UrlElicitationRequiredError,
  type SignInRequiredError,
} from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import type { SaasTarget } from '../saas-url.js';
import type { AuthFailure, AuthResult, ConnectionBinding, IBCAuthProvider } from './auth-provider.js';
import { OAuthTokenClient, type TokenSet } from './oauth-token-client.js';
import { FileTokenCache } from './token-cache.js';
import { CookieJar } from './saas/cookie-jar.js';
import { DeadTabError, InvalidTokenError, SaasClusterSession, TokenRefusedError } from './saas/cluster-session.js';
import { SAAS_BROWSER_UA, SAAS_PORTAL_ORIGIN, type PreparedConnection } from './saas/ests-types.js';
import { redactingLogger, redactString } from './saas/redact.js';
import { startMicrosoftSignIn, type MicrosoftSignInResult } from './saas/auth-code-login.js';
import type { BrowserOpener } from './saas/browser-opener.js';
import type { ClientElicitationPort } from '../../mcp/elicitation-port.js';

export interface SaasTokenSessionOptions {
  saas: SaasTarget;
  clientId: string;
  scope: string;
  stateDir: string;
  opener: BrowserOpener;
  logger: Logger;
  /** Prefills the account on Microsoft's page (BC_USERNAME). */
  loginHint?: string;
  loginTimeoutMs?: number;
  /** Clients that take URL-mode elicitation get the sign-in link when no browser can be opened. */
  elicitation?: ClientElicitationPort;
  fetchFn?: typeof fetch;
  client?: OAuthTokenClient;
  cache?: FileTokenCache;
  startSignIn?: typeof startMicrosoftSignIn;
}

const EXPIRY_SKEW_MS = 60_000;

type TokenFailure = AuthenticationError | SignInRequiredError | UrlElicitationRequiredError | ConnectionError;

/**
 * Did the token endpoint fail without judging the refresh token? Entra's own refusals carry an OAuth
 * `error` code; no code means no answer, `http_*` an answer without an OAuth body (proxy, 5xx).
 */
function isTransientTokenError(e: AuthenticationError): boolean {
  const code = e.context?.['oauthError'];
  return code === undefined || String(code).startsWith('http_')
    || code === 'temporarily_unavailable' || code === 'server_error';
}

/**
 * BC Online web-client session from a token obtained on Microsoft's own sign-in page
 * (`BC_AUTH=microsoft`, opt-in; needs `BC_CLIENT_ID`). Replaces the password window + ESTS
 * replay of `SaasWebSessionProvider` with the steps below. It opens a web-client session with a token
 * for the BC API scope, through endpoints Microsoft does not document (steps 2 to 4), so BC Online can
 * break it without notice:
 *
 *   1. the authorization code flow + PKCE in the user's browser (startMicrosoftSignIn), refreshed
 *      silently afterwards and cached in `{stateDir}/oauth-tokens.json` (mode 0600);
 *   2. the cluster from `{portal}/{tenant}/{env}/deployment/url` (no portal cookies needed);
 *   3. `POST {cluster}/auth` AUTHENTICATETOKEN ['OAUTH', token], the call the portal flow makes
 *      with the portal's token (decompiled `AuthenticateServiceController` ->
 *      `AadAuthenticationProvider.Authenticate` stores it in the web session and validates it);
 *   4. a tab (`/v`, `/boot`, `/csrf`) and `/csh` as before.
 *
 * Steps 2 to 4 verified live 2026-12-13 on a BC Online 29.2 demo tenant: a token issued to our own
 * public client (delegated `user_impersonation`, admin-consented) was accepted, OpenSession opened
 * the company and page 22 read its rows. The same token serves `bc_query` (getAccessToken), so one
 * sign-in covers both.
 *
 * The portal also sends BC an authorization code, which the server redeems to call other Microsoft
 * services as the user (decompiled 29.2 `NavUserAuthentication.ObtainUserAccessTokenAsync`). We have
 * none to send: ours is redeemed here, and a code is good only once and for our own client.
 */
export class SaasTokenSessionProvider implements IBCAuthProvider {
  private tokens: TokenSet | undefined;
  private tokenInflight: Promise<Result<TokenSet, TokenFailure>> | null = null;
  private jar = new CookieJar();
  private tab: PreparedConnection | undefined;
  /** `tokenExpiresAt`: BC's web session keeps the token it was bound with; it has no refresh token. */
  private bound: { host: string; runtimeId: string; csrfHint: string; tokenExpiresAt: number } | undefined;
  /** A sign-in whose link was handed to the client; the next call waits for its answer. */
  private pendingSignIn: Promise<MicrosoftSignInResult> | undefined;
  /** The last prepare() posted AUTHENTICATETOKEN (not the warm mintTab path). */
  private freshBind = false;
  /** A token was rejected and refreshed, and no session has opened since. */
  private refreshedAfterRejection = false;
  /** BC refused the last account: let the user pick another instead of reusing it silently. */
  private pickAccount = false;
  private readonly client: OAuthTokenClient;
  private readonly cache: FileTokenCache;
  private readonly cluster: SaasClusterSession;
  private readonly log: Logger;

  constructor(private readonly opts: SaasTokenSessionOptions) {
    this.log = redactingLogger(opts.logger);
    this.client = opts.client ?? new OAuthTokenClient({
      aadTenantId: opts.saas.aadTenantId,
      clientId: opts.clientId,
      scope: opts.scope,
    });
    this.cache = opts.cache ?? new FileTokenCache(join(opts.stateDir, 'oauth-tokens.json'));
    this.cluster = new SaasClusterSession(opts.fetchFn ?? fetch, opts.logger);
  }

  async authenticate(): Promise<Result<AuthResult, AuthFailure>> {
    const token = await this.ensureToken();
    if (isErr(token)) return token;
    return ok({ cookies: '', csrfToken: '' });
  }

  async prepare(): Promise<Result<ConnectionBinding, AuthFailure>> {
    let minted: Result<PreparedConnection, AuthFailure>;
    try {
      minted = await this.bindAndMint();
    } catch (e) {
      // A thrown network error from SaasClusterSession.request is a retryable outage.
      if (e instanceof ConnectionError) return err(e);
      throw e;
    }
    if (isErr(minted)) return minted;
    this.tab = minted.value;
    return ok({
      wsUrl: `${minted.value.tabBaseUrl.replace(/^https:/i, 'wss:')}/csh`,
      origin: SAAS_PORTAL_ORIGIN,
      httpBaseUrl: minted.value.tabBaseUrl,
      sessionTenantId: minted.value.runtimeId,
    });
  }

  private async bindAndMint(): Promise<Result<PreparedConnection, AuthFailure>> {
    this.freshBind = false;
    // A new tab opens BC's connection with the token held in the web session, so one past its expiry
    // needs a new binding first.
    if (this.bound && this.bound.tokenExpiresAt <= Date.now()) this.bound = undefined;
    if (this.bound) {
      const minted = await this.cluster.mintTab(this.jar, this.bound.host, this.bound.runtimeId, this.opts.saas.portalUrl, this.bound.csrfHint);
      if (!isErr(minted) || !(minted.error instanceof DeadTabError)) return minted;
      // The cluster no longer honors the web session: authenticate it again below.
      this.bound = undefined;
    }

    const token = await this.ensureToken();
    if (isErr(token)) return token;

    const discovered = await this.cluster.discoverByUrl(this.opts.saas);
    if (isErr(discovered)) return discovered;
    const host = new URL(discovered.value.clusterAddress).host;
    const runtimeId = discovered.value.runtimeId;

    this.jar = new CookieJar();
    const authed = await this.cluster.authenticateToken(this.jar, host, runtimeId, discovered.value.tid, {
      accessToken: token.value.accessToken,
      authorizationCode: '',
      homeAccountId: '',
      sharedAuthCookieName: '',
    });
    if (isErr(authed)) {
      if (!(authed.error instanceof TokenRefusedError)) return authed;
      // A refreshed token may do, and needs no browser. Once: the second refusal ends below.
      if (authed.error instanceof InvalidTokenError && this.expireToken()) return this.bindAndMint();
      return err(this.dropSignIn(authed.error.message));
    }
    this.freshBind = true;
    this.bound = { host, runtimeId, csrfHint: authed.value, tokenExpiresAt: token.value.expiresAt };
    return this.cluster.mintTab(this.jar, host, runtimeId, this.opts.saas.portalUrl, authed.value);
  }

  getWebSocketHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'User-Agent': SAAS_BROWSER_UA, Referer: this.opts.saas.portalUrl };
    const cookie = this.jar.headerFor(this.tab?.tabBaseUrl ?? this.opts.saas.portalUrl);
    if (cookie) headers['Cookie'] = cookie;
    return headers;
  }

  getWebSocketQueryParams(): Record<string, string> {
    return this.tab?.csrfToken ? { csrftoken: this.tab.csrfToken } : {};
  }

  isAuthenticated(): boolean {
    return Boolean(this.tokens && this.tokens.expiresAt - EXPIRY_SKEW_MS > Date.now());
  }

  /**
   * A connect that did not end in an open session. Send the token again next time, not only a new
   * tab: what BC answers to a bad token in its web session is not known for every case, and a
   * binding kept here would fail every retry the same way. Costs one request; the tokens stay.
   */
  invalidate(): void {
    this.unboundCluster();
    this.tab = undefined;
  }

  /**
   * OpenSession refused the web session (NavCancelCredentialPromptException, #69). On a warm cluster
   * binding: send the token again. Right after a fresh binding the token itself is no good: refresh
   * it, and when the refreshed one is rejected too, drop the sign-in and return the error to report.
   */
  credentialsRejected(): AuthenticationError | undefined {
    const freshBind = this.freshBind;
    this.unboundCluster();
    this.tab = undefined;
    if (!freshBind || this.expireToken()) return undefined;
    return this.dropSignIn('the session was refused after the sign-in was sent');
  }

  /** Has the next ensureToken() refresh a token BC rejected. False when that was tried already or is not possible. */
  private expireToken(): boolean {
    if (this.refreshedAfterRejection || !this.tokens?.refreshToken) return false;
    this.refreshedAfterRejection = true;
    this.persist({ ...this.tokens, expiresAt: 0 }, undefined);
    return true;
  }

  /**
   * BC does not take this sign-in: the next call opens the account picker. The error is not retried by
   * SessionManager, since each attempt would open another browser window.
   */
  private dropSignIn(reason: string): AuthenticationError {
    this.log.warn('saas-token: BC did not accept the sign-in; dropped');
    this.dropTokens();
    this.pickAccount = true;
    return new AuthenticationError(
      `Business Central did not accept the Microsoft sign-in: ${redactString(reason).replace(/\.$/, '')}. The next call opens the sign-in page again.`,
      { nonRetryable: true },
    );
  }

  /** Not on a successful bind: BC rejects the token later, at OpenSession. */
  sessionOpened(): void {
    this.refreshedAfterRejection = false;
  }

  unboundCluster(): void {
    this.freshBind = false;
    this.bound = undefined;
  }

  /** The same token for `bc_query` / BC's MCP tools; sign-in errors are thrown as their typed errors. */
  async getAccessToken(): Promise<string | undefined> {
    const token = await this.ensureToken();
    if (isErr(token)) throw token.error;
    return token.value.accessToken;
  }

  /** Single-flight: Entra rotates refresh tokens, so concurrent refreshes would race. */
  private async ensureToken(): Promise<Result<TokenSet, TokenFailure>> {
    if (this.tokenInflight) return this.tokenInflight;
    this.tokenInflight = this.ensureTokenOnce();
    try {
      return await this.tokenInflight;
    } finally {
      this.tokenInflight = null;
    }
  }

  private async ensureTokenOnce(): Promise<Result<TokenSet, TokenFailure>> {
    if (this.isAuthenticated()) return ok(this.tokens!);
    const { clientId } = this.opts;
    const { aadTenantId } = this.opts.saas;
    const cached = this.cache.load(clientId, aadTenantId);
    if (cached && cached.expiresAt - EXPIRY_SKEW_MS > Date.now()) {
      this.tokens = { accessToken: cached.accessToken, refreshToken: cached.refreshToken, expiresAt: cached.expiresAt, tokenType: 'Bearer' };
      return ok(this.tokens);
    }
    const refreshToken = cached?.refreshToken ?? this.tokens?.refreshToken;
    if (refreshToken) {
      const refreshed = await this.client.refresh(refreshToken);
      if (refreshed.ok) return ok(this.persist(refreshed.value, refreshToken));
      // An outage says nothing about the sign-in: keep it, and do not open a browser.
      if (isTransientTokenError(refreshed.error)) return err(new ConnectionError(refreshed.error.message));
      this.log.warn(`saas-token: refresh rejected (${refreshed.error.message}); signing in again`);
      this.dropTokens();
    }
    const signedIn = await this.signIn();
    if (isErr(signedIn)) return signedIn;
    this.pickAccount = false;
    this.log.info('saas-token: signed in with Microsoft');
    return ok(this.persist(signedIn.value, undefined));
  }

  private async signIn(): Promise<Result<TokenSet, TokenFailure>> {
    if (this.pendingSignIn) return this.pendingSignIn;
    const { clientId } = this.opts;
    const started = await (this.opts.startSignIn ?? startMicrosoftSignIn)({
      aadTenantId: this.opts.saas.aadTenantId,
      clientId,
      scope: this.opts.scope,
      opener: this.opts.opener,
      exchange: (code, verifier, redirectUri) => this.client.exchangeCode(code, verifier, redirectUri),
      timeoutMs: this.opts.loginTimeoutMs,
      loginHint: this.opts.loginHint || undefined,
      pickAccount: this.pickAccount,
    });
    if (isErr(started)) return started;
    const { url, opened, result, cancel } = started.value;
    if (opened) return result;
    if (!this.opts.elicitation?.url) {
      cancel();
      return result;
    }
    const pending = result.then((r) => {
      // Keep a finished sign-in even when no call waits for it; the next one reads it from here.
      if (this.pendingSignIn === pending) this.pendingSignIn = undefined;
      if (r.ok) {
        this.pickAccount = false;
        this.persist(r.value, undefined);
      }
      return r;
    });
    this.pendingSignIn = pending;
    return err(new UrlElicitationRequiredError([{
      mode: 'url',
      elicitationId: randomUUID(),
      url,
      message: 'Open this link on the computer that runs the MCP server to sign in to Business Central.',
    }]));
  }

  private persist(tokens: TokenSet, previousRefresh: string | undefined): TokenSet {
    this.tokens = { ...tokens, refreshToken: tokens.refreshToken ?? previousRefresh };
    this.cache.save({
      accessToken: this.tokens.accessToken,
      refreshToken: this.tokens.refreshToken,
      expiresAt: this.tokens.expiresAt,
      clientId: this.opts.clientId,
      aadTenantId: this.opts.saas.aadTenantId,
    });
    return this.tokens;
  }

  private dropTokens(): void {
    this.tokens = undefined;
    this.refreshedAfterRejection = false;
    this.cache.clear();
  }
}
