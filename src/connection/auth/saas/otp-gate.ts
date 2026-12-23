/** As long as the sign-in window stays open; closing it ends a wait earlier. */
const DEFAULT_OTP_TIMEOUT_MS = 5 * 60_000;

/** The sign-in window's code field, as EstsLoginClient sees it. */
export interface CodeInput {
  /** Resolves with the next code the user types. */
  wait(timeoutMs?: number): Promise<string>;
  /** Ends a pending wait (it rejects); later codes are refused. */
  reset(): void;
}

/** One-shot gate: ESTS awaits wait(); POST /mfa-code calls provide(). */
export class OtpGate implements CodeInput {
  private resolveWait: ((code: string) => void) | undefined;
  private rejectWait: ((err: Error) => void) | undefined;
  private pending: Promise<string> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  wait(timeoutMs = DEFAULT_OTP_TIMEOUT_MS): Promise<string> {
    if (this.pending) return this.pending;
    this.pending = new Promise<string>((resolve, reject) => {
      this.resolveWait = resolve;
      this.rejectWait = reject;
      this.timer = setTimeout(
        () => this.end(new Error('No verification code was entered in time')),
        timeoutMs,
      );
    });
    return this.pending;
  }

  /** False when nobody is waiting for a code: the caller must tell the user. */
  provide(code: string): boolean {
    const resolve = this.resolveWait;
    if (!resolve) return false;
    this.clear();
    resolve(code);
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
  }
}
