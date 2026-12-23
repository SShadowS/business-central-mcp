const DEFAULT_OTP_TIMEOUT_MS = 90_000;

/** What the user did in the sign-in window: typed a code, or asked for a push. */
export type MfaAnswer = { kind: 'code'; code: string } | { kind: 'push' };

export interface MfaWaitOptions {
  /** Also accept "send a push"; otherwise only a code is taken. */
  push?: boolean;
  timeoutMs?: number;
}

/** The sign-in window's side of an MFA challenge, as EstsLoginClient sees it. */
export interface MfaInput {
  wait(opts?: MfaWaitOptions): Promise<MfaAnswer>;
  /** Ends a pending wait (it rejects); later answers are refused. */
  reset(): void;
}

/** One-shot gate: ESTS awaits wait(); POST /mfa-code and /mfa-push call provide(). */
export class OtpGate implements MfaInput {
  private resolveWait: ((answer: MfaAnswer) => void) | undefined;
  private rejectWait: ((err: Error) => void) | undefined;
  private pending: Promise<MfaAnswer> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private acceptsPush = false;

  wait(opts: MfaWaitOptions = {}): Promise<MfaAnswer> {
    if (this.pending) return this.pending;
    this.acceptsPush = opts.push === true;
    this.pending = new Promise<MfaAnswer>((resolve, reject) => {
      this.resolveWait = resolve;
      this.rejectWait = reject;
      this.timer = setTimeout(
        () => this.end(new Error('No verification code was entered in time')),
        opts.timeoutMs ?? DEFAULT_OTP_TIMEOUT_MS,
      );
    });
    return this.pending;
  }

  /** False when nobody is waiting for this answer: the caller must tell the user. */
  provide(answer: MfaAnswer): boolean {
    if (!this.resolveWait) return false;
    if (answer.kind === 'push' && !this.acceptsPush) return false;
    const resolve = this.resolveWait;
    this.clear();
    resolve(answer);
    return true;
  }

  reset(): void {
    this.end(new Error('OTP cancelled'));
  }

  private end(error: Error): void {
    const reject = this.rejectWait;
    this.clear();
    reject?.(error);
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.resolveWait = undefined;
    this.rejectWait = undefined;
    this.pending = undefined;
    this.acceptsPush = false;
  }
}
