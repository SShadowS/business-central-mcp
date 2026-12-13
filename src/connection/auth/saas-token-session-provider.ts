import { join } from 'node:path';
import { err, isErr, ok, type Result } from '../../core/result.js';
import { AuthenticationError, ConnectionError, type SignInRequiredError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import type { SaasTarget } from '../saas-url.js';
import type { AuthFailure, AuthResult, ConnectionBinding, IBCAuthProvider } from './auth-provider.js';
import { OAuthTokenClient, type TokenSet } from './oauth-token-client.js';
import { FileTokenCache } from './token-cache.js';
import { CookieJar } from './saas/cookie-jar.js';
import { DeadTabError, SaasClusterSession } from './saas/cluster-session.js';
import { SAAS_BROWSER_UA, SAAS_PORTAL_ORIGIN, type PreparedConnection } from './saas/ests-types.js';
import { redactingLogger } from './saas/redact.js';
import { signInWithMicrosoft } from './saas/auth-code-login.js';
import type { BrowserOpener } from './saas/browser-opener.js';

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
  fetchFn?: typeof fetch;
  client?: OAuthTokenClient;
  cache?: FileTokenCache;
  signIn?: typeof signInWithMicrosoft;
}

const EXPIRY_SKEW_MS = 60_000;

type TokenFailure = AuthenticationError | SignInRequiredError;

/** The `tid` claim of an Entra access token (the AAD tenant GUID); '' when unreadable. */
function tenantClaim(accessToken: string): string {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { tid?: unknown };
    return typeof payload.tid === 'string' ? payload.tid : '';
  } catch {
    return '';
  }
}

/**
 * BC Online web-client session from a token obtained on Microsoft's own sign-in page
 * (`BC_AUTH=microsoft`, opt-in; needs `BC_CLIENT_ID`). Replaces the password window + ESTS
 * replay of `SaasWebSessionProvider` with:
 *
 *   1. the authorization code flow + PKCE in the user's browser (signInWithMicrosoft), refreshed
 *      silently afterwards and cached in `{stateDir}/oauth-tokens.json` (mode 0600);
 *   2. the cluster from `{portal}/{tenant}/{env}/deployment/url` (no portal cookies needed);
 *   3. `POST {cluster}/auth` AUTHENTICATETOKEN ['OAUTH', token], the call the portal flow makes
 *      with the portal's token (decompiled `AuthenticateServiceController` ->
 *      `AadAuthenticationProvider.Authenticate` stores it in the web session and validates it);
 *   4. a tab (`/v`, `/boot`, `/csrf`) and `/csh` as before.
 *
 * Verified live 2026-12-13 on a BC Online 29.2 demo tenant: a token issued to our own public
 * client (delegated `user_impersonation`, admin-consented) was accepted, OpenSession opened the
 * company and page 22 read its rows. The same token serves `bc_query` (getAccessToken), so one
 * sign-in covers both.
 */
export class SaasTokenSessionProvider implements IBCAuthProvider {
  private tokens: TokenSet | undefined;
  private tokenInflight: Promise<Result<TokenSet, TokenFailure>> | null = null;
  private jar = new CookieJar();
  private tab: PreparedConnection | undefined;
  private bound: { host: string; runtimeId: string; csrfHint: string } | undefined;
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
    const authed = await this.cluster.authenticateToken(this.jar, host, runtimeId, tenantClaim(token.value.accessToken), {
      accessToken: token.value.accessToken,
      authorizationCode: '',
      homeAccountId: '',
      sharedAuthCookieName: '',
    });
    if (isErr(authed)) {
      // BC refused the token (an RPC error, not a transport failure): sign in again next time.
      if (/^AUTHENTICATETOKEN (?!HTTP 5)/.test(authed.error.message)) this.dropTokens();
      return err(new AuthenticationError(`Business Central did not accept the Microsoft sign-in: ${authed.error.message}`));
    }
    this.bound = { host, runtimeId, csrfHint: authed.value };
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

  /** A failed upgrade: mint a new tab next time, keep the tokens and the cluster binding. */
  invalidate(): void {
    this.tab = undefined;
  }

  /** OpenSession refused the web session (NavCancelCredentialPromptException): authenticate the token again. */
  credentialsRejected(): void {
    this.tab = undefined;
    this.bound = undefined;
  }

  unboundCluster(): void {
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
      this.log.warn(`saas-token: refresh rejected (${refreshed.error.message}); signing in again`);
      this.dropTokens();
    }
    const signedIn = await (this.opts.signIn ?? signInWithMicrosoft)({
      aadTenantId,
      clientId,
      scope: this.opts.scope,
      opener: this.opts.opener,
      exchange: (code, verifier, redirectUri) => this.client.exchangeCode(code, verifier, redirectUri),
      timeoutMs: this.opts.loginTimeoutMs,
      loginHint: this.opts.loginHint || undefined,
    });
    if (isErr(signedIn)) return signedIn;
    this.log.info('saas-token: signed in with Microsoft');
    return ok(this.persist(signedIn.value, undefined));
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
    this.cache.clear();
  }
}
