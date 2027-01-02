import { isErr } from '../core/result.js';
import { BCError, CompanyNotRestoredError, ConnectionError, SessionLostError } from '../core/errors.js';
import { isNonRetryableSessionCreateError } from './session-create-error.js';
import type { BCSession } from './bc-session.js';
import type { SessionFactory } from './session-factory.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { Logger } from '../core/logger.js';
import { wireSendCount } from '../connection/bc-websocket.js';
import type { SessionCall } from './call-record.js';

export interface ReconnectOptions {
  maxRetries: number;
  baseDelayMs: number;
}

const DEFAULT_RECONNECT: ReconnectOptions = { maxRetries: 4, baseDelayMs: 1000 };

interface RestoredCompany {
  /** The company of the session that died, if known. */
  readonly expected: string | undefined;
  /** The company the new session is in. */
  readonly active: string;
}

function recreatedError({ expected, active }: RestoredCompany, impactedIds: string[], what = 'Session was lost and has been recreated.'): SessionLostError {
  const moved = expected !== undefined && active !== expected;
  const where = moved
    ? ` The new session is in company "${active}", NOT in "${expected}" as before, because switching back failed. Call bc_switch_company first; other calls are refused until then.`
    : active ? ` The session is in company "${active}", as before.` : '';
  return new SessionLostError(
    `${what}${where} Previous page contexts are no longer valid. Please re-open any pages you need.`,
    impactedIds,
    { ...(active ? { company: active } : {}), ...(moved ? { previousCompany: expected } : {}) },
  );
}

/**
 * Manages the BC session lifecycle including lazy creation and automatic recovery
 * after session death (InvalidSessionException, WebSocket disconnect).
 *
 * When a dead session is detected, the manager:
 * 1. Closes the old session
 * 2. Clears all page contexts (they reference the dead session's form IDs)
 * 3. Creates a fresh session with exponential backoff
 * 4. Switches it back to the company the dead session was in (OpenSession lands on the
 *    user's default company)
 * 5. Throws SessionLostError so the caller can inform the LLM
 *
 * BC holds the NTLM auth slot for ~15 seconds after a session crash,
 * so immediate reconnect typically fails. The exponential backoff
 * (1s, 2s, 4s, 8s by default) covers this window.
 */
export class SessionManager {
  private session: BCSession | null = null;
  private servicesInvalidated = false;
  private inFlight: Promise<BCSession> | null = null;
  /** The company of the session that died, until a new session is back in it or the caller chose one. */
  private lostCompany: string | undefined;
  private readonly reconnectOptions: ReconnectOptions;
  /** The last call in line for the session (`runCall`). */
  private lastCall: Promise<void> = Promise.resolve();
  /** How many sessions died, and the pages the last one took along. */
  private losses = 0;
  private lostPages: string[] = [];
  /** How many times opening a session failed for good, and the last error. */
  private failures = 0;
  private lastFailure: unknown;

  /** Exposed for testing -- override to avoid real delays. */
  protected delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  constructor(
    private readonly sessionFactory: SessionFactory,
    private readonly pageContextRepo: PageContextRepository,
    private readonly logger: Logger,
    reconnectOptions?: ReconnectOptions,
  ) {
    this.reconnectOptions = reconnectOptions ?? DEFAULT_RECONNECT;
  }

  get currentSession(): BCSession | null {
    return this.session;
  }

  /** The company the caller works in: while a new session is not back in it, still the lost session's. */
  get company(): string | undefined {
    return this.lostCompany ?? this.session?.companyName;
  }

  /**
   * Call before a tool runs on the session. Refuses while the session is in another company than
   * the one that died: SESSION_LOST said so once, but a caller that just repeats its call would
   * read and write there.
   */
  requireCompany(): void {
    if (this.lostCompany !== undefined && this.session !== null) {
      throw new CompanyNotRestoredError(this.session.companyName, this.lostCompany);
    }
  }

  /** bc_switch_company succeeded: the session is where the caller wants it. */
  companyChosen(): void {
    this.lostCompany = undefined;
  }

  get needsServiceRebuild(): boolean {
    return this.servicesInvalidated;
  }

  /** Mark services as rebuilt after the caller reconstructs them. */
  markServicesRebuilt(): void {
    this.servicesInvalidated = false;
  }

  /**
   * Run one tool call as a unit no other call on this session gets into, in the order the calls
   * came. A call is many requests (select a row, then act on it; open a page, then load its parts),
   * and BCSession's queue keeps only single requests apart. With two calls on one page at once the
   * second one's row selection went out between the first one's selection and its write, so a value
   * was stored in the wrong record and reported as confirmed, and a Delete removed the wrong one
   * (live, BC Online 29.2). Every entry point (MCP and REST) runs its session-bound calls through here.
   *
   * `prepare` gets the session and returns the tool to run; both belong inside, like the company
   * check before and the recovery after. Do not call it from inside a running call: it would wait
   * for itself.
   */
  runCall<T>(call: SessionCall, prepare: () => Promise<() => Promise<T>>): Promise<T> {
    const { pageContextId, record = {} } = call;
    const asked = {
      losses: this.losses,
      failures: this.failures,
      hadPage: pageContextId !== undefined && this.pageContextRepo.get(pageContextId) !== undefined,
    };
    record.sent = false;
    const run = this.lastCall.then(async () => {
      this.refuseOvertaken(asked, pageContextId);
      const tool = await prepare();
      if (!call.companyNotRestored) this.requireCompany();
      await record.beforeRun?.();
      // No other call sends anything meanwhile, so the process-wide count is this call's.
      const before = wireSendCount();
      let result: T;
      try {
        result = await tool();
      } finally {
        record.sent = wireSendCount() !== before;
      }
      result = await this.recoverAfterFatal(result);
      if (call.companyNotRestored === 'chooses' && (result as { ok?: boolean }).ok) this.companyChosen();
      return result;
    });
    this.lastCall = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Answer a call whose session went away while it waited for the calls before it. Nothing was sent for it. */
  private refuseOvertaken(asked: { losses: number; failures: number; hadPage: boolean }, pageContextId: string | undefined): void {
    // No session could be opened: every waiting call gets that answer, instead of trying again one
    // after the other, each with the full backoff.
    if (this.session === null && this.failures !== asked.failures) throw this.lastFailure;
    if (this.losses === asked.losses || !asked.hadPage || this.pageContextRepo.get(pageContextId!) !== undefined) return;
    throw recreatedError(
      { expected: this.lostCompany, active: this.session?.companyName ?? '' },
      this.lostPages,
      'Session was lost while this call waited for an earlier one, and has been recreated. Nothing was sent for this call.',
    );
  }

  /**
   * Returns an alive session, creating one if needed.
   * If the existing session is dead, performs recovery:
   * - Closes the dead session
   * - Clears all page contexts
   * - Creates a new session with exponential backoff
   * - Throws SessionLostError with the list of invalidated page context IDs
   */
  async getSession(): Promise<BCSession> {
    // Happy path: session exists and is alive
    if (this.session !== null && this.session.isAlive) {
      return this.session;
    }

    // Single-flight: concurrent callers that observe a missing/dead session all
    // await the SAME creation/recovery promise. Without this, two parallel first
    // requests each build a BCSession; the loser is overwritten and leaks its
    // WebSocket plus a scarce NTLM auth slot.
    if (this.inFlight === null) {
      this.inFlight = this.acquire().catch((e: unknown) => {
        if (this.session === null) {
          this.failures++;
          this.lastFailure = e;
        }
        throw e;
      }).finally(() => { this.inFlight = null; });
    }
    return this.inFlight;
  }

  /**
   * Call after a tool ran on the session. A fatal RPC error (`isFatalRpcError`: BC ended the
   * session, e.g. an admin cancelled it, answered with InvalidSessionException) marks the session
   * dead but reaches the caller as a bare PROTOCOL_ERROR, which reads as non-retryable. Recover
   * right away instead, so that call answers SESSION_LOST like the next one would (live, BC
   * Online: the first call after a cancelled session failed with PROTOCOL_ERROR, the second
   * answered SESSION_LOST and the third worked). Any other result is returned unchanged.
   */
  async recoverAfterFatal<T>(result: T): Promise<T> {
    const r = result as { ok?: boolean; error?: { code?: string } } | undefined;
    if (r?.ok !== false || r.error?.code !== 'PROTOCOL_ERROR') return result;
    if (this.session === null || this.session.isAlive) return result;
    await this.getSession(); // a dead session is recovered here, and that throws SessionLostError
    return result;
  }

  private async acquire(): Promise<BCSession> {
    // Re-check under the in-flight slot: another caller may have established a
    // live session between the alive-check in getSession and this point.
    if (this.session !== null && this.session.isAlive) {
      return this.session;
    }

    // Session is dead -- recover
    if (this.session !== null) {
      this.logger.info('Session is dead, initiating recovery...');

      // Collect impacted page context IDs before clearing
      const impactedIds = this.pageContextRepo.listPageContextIds();

      // Kept while a company is still to be restored. Set on every recovery, also when nobody
      // switched: we cannot tell, and going back is then a no-op, unless the user's default
      // company changed in My Settings meanwhile. The session then stays in the company the
      // caller was working in.
      this.lostCompany ??= this.session.companyName || undefined;

      // Tear down dead session
      this.session.close();
      this.session = null;

      // Clear all page contexts -- they reference the dead session's form IDs
      this.pageContextRepo.clearAll();
      this.servicesInvalidated = true;
      this.losses++;
      this.lostPages = impactedIds;

      // Attempt reconnect with exponential backoff
      const created = await this.createWithBackoff();

      if (!created.session) {
        throw new SessionLostError(
          'Session was lost and all reconnect attempts failed. The server cannot reach Business Central.',
          impactedIds,
          { reconnectFailed: true },
        );
      }

      const company = await this.restoreCompany(created.session, impactedIds);
      this.session = created.session;
      this.logger.info('Session recovered successfully');

      // Throw SessionLostError so the MCP handler returns a clear message to the LLM
      throw recreatedError(company, impactedIds);
    }

    // No session yet -- create one (first call), also with backoff for LogicalModalityViolation
    const created = await this.createWithBackoff();
    if (!created.session) {
      if (created.lastError instanceof BCError) throw created.lastError;
      throw new ConnectionError('Session creation failed after all retry attempts');
    }

    this.logger.info('BC session established');

    // The session before this one died and every reconnect failed then. A caller that switched
    // company must not go on in the default company without being told.
    const company = await this.restoreCompany(created.session, []);
    this.session = created.session;
    if (company.expected && company.active !== company.expected) throw recreatedError(company, []);
    return this.session;
  }

  /**
   * Put a new session back in the company of the one that died. Live, BC Online (2026-12-21):
   * the session died after bc_switch_company, the new one opened in the user's default company,
   * and every later write went there. Runs before the session is published in `this.session`, so
   * no concurrent caller gets it in the wrong company. The company is kept until a session is back
   * in it: when BC refuses, `requireCompany` holds calls back; when the new session dies on the
   * switch, that is a failed reconnect, and the next call tries again.
   */
  private async restoreCompany(session: BCSession, impactedIds: string[]): Promise<RestoredCompany> {
    const expected = this.lostCompany;
    if (expected && session.companyName !== expected) {
      const switched = await session.changeCompany(expected);
      if (isErr(switched)) this.logger.warn(`Could not switch back to company "${expected}": ${switched.error.message}`);
    }
    if (!session.isAlive) {
      session.close();
      throw new SessionLostError(
        `Session was lost, and the new one ended${expected ? ` while switching back to company "${expected}"` : ''}. No session is open.`,
        impactedIds,
        { reconnectFailed: true },
      );
    }
    if (session.companyName === expected) this.lostCompany = undefined;
    return { expected, active: session.companyName };
  }

  /**
   * Attempt to create a session with exponential backoff.
   * Returns the session on success, or the last create error after exhaustion.
   */
  private async createWithBackoff(): Promise<{ session: BCSession | null; lastError?: unknown }> {
    const { maxRetries, baseDelayMs } = this.reconnectOptions;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
        this.logger.info(`Reconnect attempt ${attempt}/${maxRetries} after ${delayMs}ms delay...`);
        await this.delay(delayMs);
      }

      const result = await this.sessionFactory.create();

      if (!isErr(result)) {
        result.value.onBackgroundEvents = (events) => this.pageContextRepo.applyEvents(events);
        return { session: result.value };
      }

      if (isNonRetryableSessionCreateError(result.error)) {
        throw result.error;
      }

      lastError = result.error;
      const errorMsg = result.error.message;

      if (errorMsg.includes('LogicalModalityViolation')) {
        // Mid-session violations are reconciled in BCSession.invokeUnqueued.
        // Reaching this branch means the violation surfaced during *initial*
        // connect (NTLM slot still held by a previous crashed session) or a
        // full session recreate after death. Backoff retry is the right
        // response there; nothing to abort because the new session has no
        // modals yet.
        this.logger.warn(`LogicalModalityViolation during initial connect (NTLM slot held by previous session?), attempt ${attempt + 1}: ${errorMsg}`);
      } else {
        this.logger.warn(`Session create failed on attempt ${attempt + 1}: ${errorMsg}`);
      }
    }

    return { session: null, lastError };
  }

  /** Gracefully close the session, sending CloseForm for all open forms. */
  async closeGracefully(): Promise<void> {
    if (this.session !== null) {
      await this.session.closeGracefully();
      this.session = null;
    }
  }

  /** Abrupt close (for signal handlers that can't be async). */
  close(): void {
    if (this.session !== null) {
      this.session.close();
      this.session = null;
    }
  }
}
