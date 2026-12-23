import { err, ok, type Result } from '../../../core/result.js';
import { AuthenticationError, ConnectionError } from '../../../core/errors.js';
import type { Logger } from '../../../core/logger.js';
import { parseSaasUrl } from '../../saas-url.js';
import { CookieJar } from './cookie-jar.js';
import {
  extractForm,
  isRemoteSignIn,
  pageInfo,
  parseConfig,
} from './html-extract.js';
import { redactingLogger } from './redact.js';
import { fetchWithJar } from './saas-http.js';
import { type EstsStatus, type SasJson } from './ests-types.js';
import type { MfaInput } from './otp-gate.js';

const ESTS_ORIGIN = 'https://login.microsoftonline.com';
const MAX_REDIRECTS = 8;
const MFA_POLL_MS = 2000;
const MFA_TIMEOUT_MS = 90_000;
/** Codes tried per challenge before the user starts over (Entra locks accounts on repeated misses). */
const MAX_CODE_ATTEMPTS = 3;

type FetchFn = typeof fetch;
type Sleeper = (ms: number) => Promise<void>;

interface Page {
  res: Response;
  html: string;
  url: string;
}

/** One SAS challenge; every BeginAuth/EndAuth answer rotates the two tokens. */
interface SasChallenge {
  beginUrl: string;
  endUrl: string;
  flowToken: string;
  ctx: string;
}

/** What to tell the user when Entra refused the code itself; undefined for any other failure. */
function refusedCodeMessage(ended: SasJson): string | undefined {
  const result = ended.ResultValue ?? '';
  if (/duplicatecode/i.test(result)) {
    return 'That code was already used. Wait for the next code and enter it.';
  }
  if (/OathCodeIncorrect|WrongCode|InvalidOTP/i.test(result)) {
    return 'Microsoft did not accept that code. It may be mistyped or expired. Enter the current code.';
  }
  return undefined;
}

function str(cfg: Record<string, unknown>, key: string): string {
  const v = cfg[key];
  return typeof v === 'string' ? v : '';
}

function absUrl(url: string, base: string): string {
  return new URL(url, base).toString();
}

function looksLikeMfa(html: string): boolean {
  const info = pageInfo(html);
  if (info.proofs.length > 0) return true;
  const id = `${info.pgid} ${info.hpgid}`.toLowerCase();
  return /tfa|sas|mfa|authmethod|convergedtfa|phoneapp/i.test(id);
}

function looksLikeKmsi(html: string): boolean {
  return /kmsi/i.test(pageInfo(html).pgid) || /kmsi/i.test(html.slice(0, 4000));
}

export class EstsLoginClient {
  private readonly log: Logger;

  constructor(
    private readonly fetchFn: FetchFn,
    private readonly jar: CookieJar,
    logger: Logger,
    private readonly onStatus: (s: EstsStatus) => void,
    private readonly sleep: Sleeper,
    private readonly now: () => number = Date.now,
  ) {
    this.log = redactingLogger(logger);
  }

  async login(opts: {
    username: string;
    password: string;
    portalUrl: string;
    mfaInput?: MfaInput;
  }): Promise<Result<void, AuthenticationError>> {
    const saas = parseSaasUrl(opts.portalUrl.replace(/\/+$/, ''));
    if (!saas) {
      return err(new AuthenticationError('not a SaaS portal URL', { nonRetryable: true }));
    }
    this.log.info('saas-web: ESTS phase=signing-in');
    this.onStatus({ phase: 'signing-in', message: 'Contacting Microsoft sign-in…' });
    try {
      await this.loginInner(opts.username, opts.password, saas.portalUrl, saas.aadTenantId, opts.mfaInput);
      if (!this.jar.hasPortalAuth()) {
        return err(new AuthenticationError('ESTS finished without a portal session cookie', { nonRetryable: true }));
      }
      this.log.info('saas-web: ESTS phase=done');
      this.onStatus({ phase: 'done', message: 'Signed in.' });
      return ok(undefined);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.onStatus({ phase: 'error', message });
      // Typed errors keep their retryability: an AuthenticationError carries
      // its own (the MFA throttle is retryable), and a ConnectionError
      // (network blip mid-sign-in) is an outage, not a terminal failure.
      // Everything else is a hard sign-in failure. Note the retryability on
      // this Result is currently consumed only by future session-layer
      // callers — LoginWindow.handleLogin re-shows the form on any error and
      // lets the user resubmit regardless.
      if (e instanceof AuthenticationError) return err(e);
      if (e instanceof ConnectionError) return err(new AuthenticationError(message));
      return err(new AuthenticationError(message, { nonRetryable: true }));
    }
  }

  private async loginInner(
    username: string,
    password: string,
    portalUrl: string,
    _aadTenantId: string,
    mfaInput?: MfaInput,
  ): Promise<void> {
    let page = await this.request(portalUrl);
    page = await this.followRedirects(page);
    // An ESTS session already in the jar (a LoginWindow retry after an attempt that got
    // past the password, #67): authorize answers the form_post to /remote-sign-in, not
    // the login page. Skip the password flow; the finish below posts it.
    const sso = extractForm(page.html);
    if (!sso || !isRemoteSignIn(sso)) page = await this.signInWithPassword(page, username, password, mfaInput);

    const signed = extractForm(page.html);
    if (signed && isRemoteSignIn(signed)) {
      this.onStatus({ phase: 'finishing', message: 'Opening Business Central…' });
      page = await this.finishOidc(page);
    }

    const leftover = pageInfo(page.html);
    if (leftover.err) {
      throw new Error(leftover.err);
    }
    if (page.url.includes('login.microsoftonline.com') && parseConfig(page.html) && !extractForm(page.html)?.fields['code']) {
      throw new Error(`still on Entra (${leftover.pgid || 'unknown page'})`);
    }
  }

  private async signInWithPassword(
    page: Page,
    username: string,
    password: string,
    mfaInput?: MfaInput,
  ): Promise<Page> {
    if (!page.url.includes('login.microsoftonline.com') && !parseConfig(page.html)) {
      throw new Error('portal did not redirect to Entra authorize');
    }
    const cfg = parseConfig(page.html);
    if (!cfg) throw new Error('no $Config on Entra login page');

    const gctUrl = str(cfg, 'urlGetCredentialType') || `${ESTS_ORIGIN}/common/GetCredentialType?mkt=en-US`;
    await this.request(gctUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        username,
        isOtherIdpSupported: true,
        checkPhones: false,
        isRemoteNGCSupported: true,
        isCookieBannerShown: false,
        isFidoSupported: true,
        originalRequest: str(cfg, 'sCtx'),
        flowToken: str(cfg, 'sFT'),
      }),
    });

    this.onStatus({ phase: 'signing-in', message: 'Checking password…' });
    const postUrl = absUrl(str(cfg, 'urlPost'), ESTS_ORIGIN);
    page = await this.request(postUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: ESTS_ORIGIN,
        Referer: page.url,
      },
      body: new URLSearchParams({
        login: username,
        loginfmt: username,
        passwd: password,
        PPFT: str(cfg, 'sFT'),
        PPSX: 'PassportRN',
        canary: str(cfg, 'canary'),
        ctx: str(cfg, 'sCtx'),
        hpgrequestid: '',
        flowToken: str(cfg, 'sFT'),
        NewUser: '1',
        FoundMSAs: '',
        fspost: '0',
        i21: '0',
        CookieDisclosure: '0',
        IsFidoSupported: '1',
        isSignupPost: '0',
        i13: '0',
        type: '11',
        LoginOptions: '3',
        lrt: '',
        lrtPartition: '',
        hisRegion: '',
        hisScaleUnit: '',
      }).toString(),
    });
    page = await this.followRedirects(page);
    return this.drainInterrupts(page, username, mfaInput);
  }

  private async drainInterrupts(
    start: Page,
    username: string,
    mfaInput?: MfaInput,
  ): Promise<Page> {
    let page = start;
    for (let i = 0; i < 10; i++) {
      const form = extractForm(page.html);
      if (form && isRemoteSignIn(form)) {
        return this.finishOidc(page);
      }
      const info = pageInfo(page.html);
      if (info.err) throw new Error(info.err);
      if (looksLikeKmsi(page.html)) {
        page = await this.postKmsi(page);
        continue;
      }
      if (looksLikeMfa(page.html)) {
        page = await this.completeMfa(page, username, mfaInput);
        continue;
      }
      return page;
    }
    throw new Error('too many Entra interrupts');
  }

  private async postKmsi(page: Page): Promise<Page> {
    const cfg = parseConfig(page.html);
    if (!cfg) throw new Error('KMSI page has no $Config');
    const action = absUrl(str(cfg, 'urlPost') || '/kmsi', page.url);
    const next = await this.postForm(action, {
      LoginOptions: '1',
      type: '28',
      ctx: str(cfg, 'sCtx'),
      hpgrequestid: '',
      flowToken: str(cfg, 'sFT'),
      canary: str(cfg, 'canary'),
      i19: '',
    }, page.url);
    return this.followRedirects(next);
  }

  private async completeMfa(
    page: Page,
    username: string,
    mfaInput?: MfaInput,
  ): Promise<Page> {
    const cfg = parseConfig(page.html);
    if (!cfg) throw new Error('MFA page has no $Config');
    const info = pageInfo(page.html);
    const processUrl = str(cfg, 'urlPost') ? absUrl(str(cfg, 'urlPost'), page.url) : `${ESTS_ORIGIN}/common/SAS/ProcessAuth`;
    const sas: SasChallenge = {
      beginUrl: str(cfg, 'urlBeginAuth') || `${ESTS_ORIGIN}/common/SAS/BeginAuth`,
      endUrl: str(cfg, 'urlEndAuth') || `${ESTS_ORIGIN}/common/SAS/EndAuth`,
      flowToken: str(cfg, 'sFT'),
      ctx: str(cfg, 'sCtx'),
    };

    const hasPush = info.proofs.includes('PhoneAppNotification');
    const hasOtp = info.proofs.includes('PhoneAppOTP');
    let method: string;
    if (hasPush && hasOtp && mfaInput) {
      // Ask before BeginAuth: it is what sends the push, and on a shared
      // account the phone may belong to somebody else.
      const answer = mfaInput.wait({ push: true });
      this.onStatus({
        phase: 'mfa',
        codeInput: true,
        pushChoice: true,
        message: 'No request has been sent to a phone yet.',
      });
      const first = await answer;
      const code = first.kind === 'code' ? first.code : await this.approvePush(sas, mfaInput);
      method = code === undefined ? 'PhoneAppNotification' : 'PhoneAppOTP';
      if (code !== undefined) await this.verifyCode(sas, method, mfaInput, code);
    } else if (hasPush || info.proofs.length === 0) {
      method = 'PhoneAppNotification';
      await this.approvePush(sas);
    } else {
      method = hasOtp ? 'PhoneAppOTP' : info.proofs[0]!;
      if (!mfaInput) throw new Error('MFA code required but no mfaInput was provided');
      await this.verifyCode(sas, method, mfaInput);
    }

    const processed = await this.postForm(processUrl, {
      type: '19',
      request: sas.ctx,
      mfaAuthMethod: method,
      login: username,
      flowToken: sas.flowToken,
      canary: str(cfg, 'canary'),
      hpgrequestid: '',
      ctx: sas.ctx,
    }, page.url);
    return this.followRedirects(processed);
  }

  /**
   * Sends the push and polls until it is approved. With `codeInput`, a code the
   * user types meanwhile ends the wait and is returned instead.
   */
  private async approvePush(sas: SasChallenge, codeInput?: MfaInput): Promise<string | undefined> {
    const method = 'PhoneAppNotification';
    this.onStatus({ phase: 'mfa', message: 'Sending the request to Microsoft Authenticator…' });
    // Push needs an auth session to poll (EndAuth's SessionId is
    // began.CorrelationId), so BeginAuth is retried on Retry:true
    // (throttle) and an explicit rejection WITHOUT a CorrelationId fails
    // fast — polling would run 90s against an undefined SessionId. The
    // presence test is deliberately vocabulary-free (ESTS's ResultValue
    // set is large and undocumented; the EndAuth poll judges everything
    // else), and an unparseable body ({} from sasPost) falls through.
    // Known trade-off: a hard failure that carries a request-correlation
    // id proceeds to polling, where EndAuth's own error handling (or the
    // 90s cap) judges it — no reliable wire signal distinguishes a
    // session id from a trace id.
    let began: SasJson;
    for (let attempt = 0; ; attempt++) {
      began = await this.beginAuth(sas, method);
      if (began.Success !== false || began.Retry !== true || attempt >= 2) break;
      await this.sleep(MFA_POLL_MS);
    }
    if (began.Success === false && !began.CorrelationId) {
      if (began.Retry) {
        // A throttle clears in seconds — keep it retryable (no
        // nonRetryable flag), not a terminal auth failure. Today the
        // LoginWindow re-shows the form on any error, so the user can
        // simply resubmit; the flag matters to future session-layer
        // consumers of login()'s Result.
        throw new AuthenticationError('MFA BeginAuth failed: throttled by Entra (retries exhausted); retry shortly');
      }
      throw new Error(`MFA BeginAuth failed: ${began.Message ?? began.ResultValue ?? 'unknown error'}`);
    }

    let code: string | undefined;
    let inputError: Error | undefined;
    // Outlives the push deadline, so that one decides when nobody answers.
    const typed = codeInput?.wait({ timeoutMs: MFA_TIMEOUT_MS * 2 }).then(
      (answer) => { if (answer.kind === 'code') code = answer.code; },
      (e: unknown) => { inputError = e instanceof Error ? e : new Error(String(e)); },
    );
    const entropy = began.Entropy !== undefined && began.Entropy !== '' ? String(began.Entropy) : '';
    this.onStatus({
      phase: 'mfa',
      entropy: entropy || undefined,
      pushWaiting: true,
      codeInput: codeInput !== undefined,
      message: entropy ? `Pick ${entropy} in Microsoft Authenticator` : 'Approve the sign-in in Microsoft Authenticator',
    });
    try {
      const deadline = this.now() + MFA_TIMEOUT_MS;
      while (this.now() < deadline) {
        await (typed ? Promise.race([this.sleep(MFA_POLL_MS), typed]) : this.sleep(MFA_POLL_MS));
        if (inputError) throw inputError;
        if (code !== undefined) return code;
        const last = await this.endAuth(sas, method, { SessionId: began.CorrelationId });
        const result = last.ResultValue ?? '';
        if (last.Success === true || result === 'Success') return undefined;
        if (result && result !== 'PendingAuthentication' && !last.Retry) {
          throw new Error(`MFA EndAuth: ${result} ${last.Message ?? ''}`);
        }
      }
      if (code !== undefined) return code;
      throw new Error('MFA push timed out (90s)');
    } finally {
      codeInput?.reset();
    }
  }

  /** Verifies a code (authenticator or SMS); a refused one is asked for again on the same challenge. */
  private async verifyCode(
    sas: SasChallenge,
    method: string,
    mfaInput: MfaInput,
    firstCode?: string,
  ): Promise<void> {
    // A single ungated BeginAuth: a failed or throttled one must not dead-end
    // the flow; the code prompt plus EndAuth judge the sign-in.
    const began = await this.beginAuth(sas, method);
    const prompt = method === 'OneWaySMS'
      ? 'Enter the code sent to your phone'
      : 'Enter the current code from your authenticator app or password manager';
    let code = firstCode;
    let codeError: string | undefined;
    for (let attempt = 1; ; attempt++) {
      if (code === undefined) {
        const answer = mfaInput.wait();
        this.onStatus({ phase: 'mfa', codeInput: true, codeError, message: prompt });
        const given = await answer;
        code = given.kind === 'code' ? given.code : '';
      }
      if (!code) throw new Error('empty MFA code');
      this.onStatus({ phase: 'mfa', message: 'Checking the code…' });
      const ended = await this.endAuth(sas, method, {
        SessionId: began.SessionId ?? began.CorrelationId,
        AdditionalAuthData: code,
      });
      code = undefined;
      if (ended.Success === true || ended.ResultValue === 'Success') return;
      codeError = refusedCodeMessage(ended);
      if (!codeError) throw new Error(`MFA rejected: ${ended.ResultValue ?? ended.Message ?? 'unknown'}`);
      if (attempt >= MAX_CODE_ATTEMPTS) {
        throw new Error(`Microsoft did not accept ${MAX_CODE_ATTEMPTS} codes in a row. Check that the code belongs to this account and that the clock of the device showing it is right, then sign in again.`);
      }
    }
  }

  private beginAuth(sas: SasChallenge, method: string): Promise<SasJson> {
    return this.sasStep(sas, sas.beginUrl, { AuthMethodId: method, Method: 'BeginAuth' });
  }

  private endAuth(sas: SasChallenge, method: string, extra: Record<string, unknown>): Promise<SasJson> {
    return this.sasStep(sas, sas.endUrl, { AuthMethodId: method, Method: 'EndAuth', ...extra });
  }

  private async sasStep(sas: SasChallenge, url: string, body: Record<string, unknown>): Promise<SasJson> {
    const json = await this.sasPost(url, { ...body, ctx: sas.ctx, flowToken: sas.flowToken });
    if (json.FlowToken) sas.flowToken = json.FlowToken;
    if (json.Ctx) sas.ctx = json.Ctx;
    return json;
  }

  private async finishOidc(page: Page): Promise<Page> {
    const form = extractForm(page.html);
    if (!form || !isRemoteSignIn(form)) return page;
    this.onStatus({ phase: 'finishing', message: 'Opening Business Central…' });
    const action = absUrl(form.action, 'https://businesscentral.dynamics.com');
    const rs = await this.postForm(action, form.fields, page.url);
    return this.followRedirects(rs);
  }

  private async postForm(action: string, fields: Record<string, string>, referer: string): Promise<Page> {
    return this.request(action, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: new URL(action).origin,
        Referer: referer,
      },
      body: new URLSearchParams(fields).toString(),
    });
  }

  private async sasPost(url: string, body: Record<string, unknown>): Promise<SasJson> {
    const page = await this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      return JSON.parse(page.html) as SasJson;
    } catch {
      return {};
    }
  }

  private async followRedirects(page: Page): Promise<Page> {
    let cur = page;
    for (let i = 0; i < MAX_REDIRECTS; i++) {
      const next = cur.res.headers.get('location');
      if (!(cur.res.status >= 300 && cur.res.status < 400 && next)) return cur;
      cur = await this.request(absUrl(next, cur.url));
    }
    if (cur.res.status >= 300 && cur.res.status < 400 && cur.res.headers.get('location')) {
      throw new Error('too many redirects');
    }
    return cur;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Page> {
    const { res, html } = await fetchWithJar(this.fetchFn, this.jar, url, init);
    return { res, html, url };
  }
}
