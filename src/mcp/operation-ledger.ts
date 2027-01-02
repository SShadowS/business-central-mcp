import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../core/logger.js';
import type { TargetDescriptor } from '../operations/target-descriptor.js';
import { isSuccessfulWrite, sameValue, type WriteStatus } from '../protocol/write-outcome.js';

/**
 * File-backed record of mutating tool calls keyed by a caller-supplied
 * operationId (Stripe idempotency-key model, epic #17). One JSON file per id
 * under `{stateDir}/operations/`, so a restarted process still knows what an
 * earlier one sent.
 *
 * - `sent`: the call started and has not returned (or the process died mid-call).
 * - `completed`: the call returned; `result` is the tool's output value to replay
 *   (each transport renders it the way it rendered the first response).
 * - `unknown`: the call failed in a way that may have committed server-side
 *   (timeout, session loss, transport error).
 *
 * Retention (#29): `prune()` deletes `completed` entries older than
 * `completedTtlMs` (so replay is time-limited), `sent`/`unknown` entries older
 * than `inDoubtTtlMs` (long: these are the ones someone must investigate, and a
 * young `sent` entry is an in-flight call), and orphaned `*.tmp` files.
 */
export type OperationStatus = 'sent' | 'completed' | 'unknown';

/**
 * Entry format version (#37). 2 = `result` is the raw output value (#30). 3 = bc_write_data results
 * carry a per-field `status`, 4 = bc_close_page results carry `closedPages`; the output schemas
 * require both.
 * Unversioned entries hold either the pre-#30 MCP envelope or (#30 until #37)
 * the raw value; `upgradeEntry` tells them apart.
 */
export const LEDGER_FORMAT_VERSION = 4;

export interface OperationEntry {
  v: number;
  operationId: string;
  tool: string;
  inputDigest: string;
  status: OperationStatus;
  result?: unknown;
  error?: { code?: string; message: string };
  /**
   * Set when settled: true only when the tool proved from BC's response that
   * re-running the same call cannot double-apply (see src/protocol/replay-safety.ts).
   * Always false for `unknown`.
   */
  replaySafe?: boolean;
  /** What the call targeted, captured before it ran (survives session loss). */
  target?: TargetDescriptor;
  createdAt: string;
  updatedAt: string;
}

/** Order-independent SHA-256 of a JSON value (object keys sorted recursively). */
export function digestInput(value: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon((v as Record<string, unknown>)[k])]))
        : v;
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

export interface LedgerRetention {
  /** Age (from updatedAt) after which a `completed` entry is deleted and its id runs fresh again. */
  completedTtlMs: number;
  /** Age (from updatedAt) after which a `sent`/`unknown` entry is deleted. */
  inDoubtTtlMs: number;
}

export const DEFAULT_RETENTION: LedgerRetention = { completedTtlMs: 24 * 3_600_000, inDoubtTtlMs: 30 * 24 * 3_600_000 };
/** A temp file older than this was left by a process killed mid-write. */
const ORPHAN_TMP_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 3_600_000;

/**
 * Drop inline download bytes before storing a result: a replay returns the file
 * metadata (and savedPath when BC_DOWNLOAD_DIR is set), not megabytes of base64.
 * Each stripped entry gets a `NOT_REPLAYED` error so a replay never looks like a
 * successful capture (Download contract: bytes on every success, error otherwise).
 */
function stripDownloadBytes(result: unknown): unknown {
  const downloads = (result as { downloads?: unknown } | null | undefined)?.downloads;
  if (!Array.isArray(downloads)) return result;
  return {
    ...(result as object),
    downloads: downloads.map(d => {
      const { bytes, ...meta } = d as { bytes?: unknown; savedPath?: string };
      if (bytes === undefined) return meta;
      const where = meta.savedPath ? `the file was saved to ${meta.savedPath}` : 'the file was delivered only in the original response';
      return { ...meta, error: { code: 'NOT_REPLAYED', message: `Download bytes are not replayed from the operation ledger; ${where}. Re-run the action with a new operationId to fetch it again.` } };
    }),
  };
}

/**
 * Bring a stored entry to the current format. Never releases or re-runs
 * anything: an entry that cannot be converted exactly may still have reached
 * BC, so it is surfaced as `unknown` (OPERATION_IN_DOUBT on retry, then
 * bc_get_operation reads the record back).
 *
 * Unversioned `completed` entries come from two eras. Before #30 the result was
 * the MCP envelope the handler built for a successful call, always exactly
 * `{content:[{type:'text', text: JSON.stringify(value, null, 2)}]}`, so the raw
 * value is recovered losslessly by parsing that text. From #30 until `v` was
 * added the result was already the raw value; it can never take that
 * single-key envelope shape, because every mutating tool output carries
 * `replaySafe`. Download bytes are stripped again (entries written before #29
 * kept them; stripping is idempotent).
 */
function upgradeEntry(raw: Omit<OperationEntry, 'v'> & { v?: unknown }): OperationEntry {
  if (raw.v === LEDGER_FORMAT_VERSION) return raw as OperationEntry;
  if (raw.v === 3) return withClosedPages({ ...raw, v: LEDGER_FORMAT_VERSION });
  if (raw.v === 2) return withClosedPages(withWriteStatus({ ...raw, v: LEDGER_FORMAT_VERSION }));
  const inDoubt = (why: string): OperationEntry => ({
    ...raw, v: LEDGER_FORMAT_VERSION, status: 'unknown', replaySafe: false, result: undefined,
    error: { code: 'LEDGER_FORMAT', message: `Operation ledger entry ${why}; it is treated as in doubt.` },
  });
  if (raw.v !== undefined) return inDoubt(`has unsupported format version ${String(raw.v)}`);
  if (raw.status !== 'completed') return { ...raw, v: LEDGER_FORMAT_VERSION };
  const content = (raw.result as { content?: unknown } | null | undefined)?.content;
  const only = Array.isArray(content) && content.length === 1 ? content[0] as { type?: unknown; text?: unknown } : undefined;
  if (Object.keys(raw.result ?? {}).length !== 1 || only?.type !== 'text' || typeof only.text !== 'string') {
    return withClosedPages(withWriteStatus({ ...raw, v: LEDGER_FORMAT_VERSION, result: stripDownloadBytes(raw.result) }));
  }
  try {
    return withClosedPages(withWriteStatus({ ...raw, v: LEDGER_FORMAT_VERSION, result: stripDownloadBytes(JSON.parse(only.text)) }));
  } catch {
    return inDoubt('has a pre-#30 envelope whose text is not JSON');
  }
}

/**
 * Give a completed bc_close_page entry from before version 4 the `closedPages` its schema now
 * requires. Empty: until then a close never removed another page.
 */
function withClosedPages(entry: OperationEntry): OperationEntry {
  if (entry.status !== 'completed' || entry.tool !== 'bc_close_page') return entry;
  return { ...entry, result: { closedPages: [], ...(entry.result as object) } };
}

/**
 * Give a completed bc_write_data entry from before version 3 the per-field `status` its schema now
 * requires, from what it recorded: `success: false` was a field refused before sending, no echo means
 * BC never confirmed the value, and an echoed value is compared with the one asked for (kept in
 * `target.args.fields`). `newValue` was then only the request when BC had echoed nothing, so it is
 * dropped there. `replaySafe` follows today's rule too: only when every field is confirmed. Only the
 * report changes; the entry stays completed and is never re-run.
 */
function withWriteStatus(entry: OperationEntry): OperationEntry {
  const out = entry.result as { results?: unknown } | null | undefined;
  if (entry.status !== 'completed' || entry.tool !== 'bc_write_data' || !Array.isArray(out?.results)) return entry;
  const asked = ((entry.target as { args?: { fields?: unknown } } | undefined)?.args?.fields ?? {}) as Record<string, unknown>;
  const results = (out.results as Array<Record<string, unknown>>).map(({ newValue, ...r }) => {
    if (r['status'] !== undefined) return { ...r, ...(newValue !== undefined ? { newValue } : {}) };
    const request = asked[String(r['fieldName'])];
    const status: WriteStatus = r['success'] !== true ? 'notSent'
      : r['echoed'] !== true || typeof newValue !== 'string' ? 'unconfirmed'
        : typeof request === 'string' && sameValue(request, { stringValue: newValue }, {}) ? 'confirmed' : 'adjusted';
    return { ...r, status, success: isSuccessfulWrite(status), ...(status === 'confirmed' || status === 'adjusted' ? { newValue } : {}) };
  });
  const replaySafe = entry.replaySafe === true && results.every(r => (r as { status?: unknown }).status === 'confirmed');
  return { ...entry, replaySafe, result: { ...out, results, allSucceeded: results.every(r => (r as { success?: unknown }).success === true), replaySafe } };
}

export class OperationLedger {
  private readonly dir: string;
  /** Temp names of this instance's claims, kept linked until settle/release. */
  private readonly claimTmps = new Map<string, string>();

  constructor(stateDir: string, private readonly retention: LedgerRetention = DEFAULT_RETENTION) {
    this.dir = join(stateDir, 'operations');
  }

  /**
   * Delete expired entries and orphaned temp files; returns how many files were
   * removed. Safe while other processes share the directory: every delete is
   * `force`, and a deleted `completed` entry only means the next call with that
   * id runs fresh (the TTL case).
   */
  async prune(now = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw e;
    }
    let removed = 0;
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        let expired = false;
        if (name.endsWith('.tmp')) {
          expired = now - (await stat(path)).mtimeMs > ORPHAN_TMP_MS;
        } else if (name.endsWith('.json')) {
          const entry = upgradeEntry(JSON.parse(await readFile(path, 'utf8')));
          const ttl = entry.status === 'completed' ? this.retention.completedTtlMs : this.retention.inDoubtTtlMs;
          expired = now - Date.parse(entry.updatedAt) > ttl;
        }
        if (expired) {
          await rm(path, { force: true });
          removed++;
        }
      } catch (e) {
        // Vanished under a concurrent prune/settle, or unreadable: leave it.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      }
    }
    return removed;
  }

  /** Prune now and then hourly, on a timer that never keeps the process alive. */
  startPruning(logger: Pick<Logger, 'info' | 'warn'>): void {
    const run = (): void => {
      this.prune().then(
        n => { if (n > 0) logger.info(`Operation ledger: pruned ${n} expired file(s)`); },
        e => logger.warn(`Operation ledger prune failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    };
    run();
    setInterval(run, PRUNE_INTERVAL_MS).unref();
  }

  async get(operationId: string): Promise<OperationEntry | undefined> {
    try {
      return upgradeEntry(JSON.parse(await readFile(this.pathFor(operationId), 'utf8')));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }

  /**
   * Atomically claim an id as `sent`. Returns the existing entry instead when
   * the id is already taken (by this or another process), so two concurrent
   * calls with one id can never both execute.
   */
  async claim(operationId: string, tool: string, inputDigest: string, target?: TargetDescriptor): Promise<{ claimed: true } | { claimed: false; existing: OperationEntry }> {
    await mkdir(this.dir, { recursive: true });
    const now = new Date().toISOString();
    const entry: OperationEntry = { v: LEDGER_FORMAT_VERSION, operationId, tool, inputDigest, status: 'sent', ...(target ? { target } : {}), createdAt: now, updatedAt: now };
    // Write the full entry to a private temp file, then publish it with link():
    // atomic create-if-absent (EEXIST when taken), so a concurrent claimer or a
    // restart after a crash never reads an empty/truncated entry.
    const path = this.pathFor(operationId);
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(entry));
    try {
      await link(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const existing = await this.get(operationId);
      if (!existing) throw new Error(`Operation ledger entry ${operationId} vanished during claim`);
      return { claimed: false, existing };
    }
    // Keep the temp name until the entry is replaced (#102). On Windows, removing
    // it while a virus scanner still holds it open leaves that link pending
    // delete, and while it is, rename() over the entry fails EPERM, for 10s and
    // more (reproduced: 8 processes claiming and settling in parallel). The
    // settle then throws and the call that ran answers an internal error. A
    // name left behind by a crash is an orphan prune() removes.
    this.claimTmps.set(operationId, tmp);
    return { claimed: true };
  }

  /** Remove the claim's temp name once the entry no longer shares its file. */
  private async dropClaimTmp(operationId: string): Promise<void> {
    const tmp = this.claimTmps.get(operationId);
    if (tmp === undefined) return;
    this.claimTmps.delete(operationId);
    await rm(tmp, { force: true });
  }

  async settle(operationId: string, update: Pick<OperationEntry, 'status' | 'result' | 'error' | 'replaySafe'>): Promise<void> {
    await this.replace(operationId, { ...update, result: stripDownloadBytes(update.result) });
  }

  /** Record what the claimed call acts on, when that changed while it waited for its turn. */
  async retarget(operationId: string, target: TargetDescriptor): Promise<void> {
    await this.replace(operationId, { target });
  }

  private async replace(operationId: string, update: Partial<OperationEntry>): Promise<void> {
    const current = await this.get(operationId);
    if (!current) throw new Error(`Operation ledger has no entry for ${operationId}`);
    const next: OperationEntry = { ...current, ...update, updatedAt: new Date().toISOString() };
    const path = this.pathFor(operationId);
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next));
    await rename(tmp, path);
    await this.dropClaimTmp(operationId);
  }

  /** Drop an entry whose call provably changed nothing, so the id can be reused. */
  async release(operationId: string): Promise<void> {
    await rm(this.pathFor(operationId), { force: true });
    await this.dropClaimTmp(operationId);
  }

  // Hash the id: it is caller-controlled and must never become a path segment.
  private pathFor(operationId: string): string {
    return join(this.dir, `${createHash('sha256').update(operationId).digest('hex')}.json`);
  }
}
