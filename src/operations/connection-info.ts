import { ok, type Result } from '../core/result.js';
import type { BCError } from '../core/errors.js';
import { targetHint, type CompanyState, type ConnectionTarget } from '../core/connection-target.js';

export interface ConnectionInfoOutput {
  target: ConnectionTarget;
  /** `not started` before the first UI call, `open`, or `lost` (the next UI call reconnects). */
  session: 'not started' | 'open' | 'lost';
  company: CompanyState;
  /** The same one-line summary connection and sign-in errors carry as `details.connection`. */
  summary: string;
}

/**
 * bc_connection_info: which BC this server is configured for and what it knows right now,
 * read from settings and the current session only. Sends nothing to BC, opens no page and
 * never starts a sign-in, so it answers even when the target is wrong or unreachable.
 */
export class ConnectionInfoOperation {
  constructor(
    private readonly target: ConnectionTarget,
    private readonly state: () => { session: ConnectionInfoOutput['session']; company: CompanyState },
  ) {}

  async execute(): Promise<Result<ConnectionInfoOutput, BCError>> {
    const { session, company } = this.state();
    return ok({ target: this.target, session, company, summary: targetHint(this.target, company) });
  }
}

/** Session state for ConnectionInfoOperation and the error hint, read live from the session manager. */
export function connectionState(
  currentSession: () => { isAlive: boolean; companyName: string } | null,
  odataDefault: string | undefined,
): { session: ConnectionInfoOutput['session']; company: CompanyState } {
  const s = currentSession();
  const session = s === null ? 'not started' : s.isAlive ? 'open' : 'lost';
  return { session, company: { active: s?.isAlive && s.companyName ? s.companyName : null, odataDefault: odataDefault ?? null } };
}
