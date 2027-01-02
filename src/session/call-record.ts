/**
 * What one tool call did, shared between the caller that reports its outcome (replay gate, MCP
 * handler, REST route) and `SessionManager.runCall`, which runs it.
 */
export interface CallRecord {
  /**
   * Whether the tool sent BC anything. False is proof that a failed call changed nothing; the frames
   * of a reconnect before or after it do not count. Undefined when nobody watched (a tool that
   * reaches BC over HTTP): assume it did.
   */
  sent?: boolean;
  /** Runs when it is the call's turn, just before the tool: page state read here is what the tool acts on. */
  beforeRun?: () => Promise<void>;
}

/** What `SessionManager.runCall` has to know about a call. */
export interface SessionCall {
  /** The page the call works on, if it names one. */
  pageContextId?: string;
  /** See `ToolDefinition.companyNotRestored`. */
  companyNotRestored?: 'runs' | 'chooses';
  record?: CallRecord;
}

/** The page a tool input names. */
export function pageOf(input: unknown): string | undefined {
  const id = (input as { pageContextId?: unknown } | null | undefined)?.pageContextId;
  return typeof id === 'string' ? id : undefined;
}
