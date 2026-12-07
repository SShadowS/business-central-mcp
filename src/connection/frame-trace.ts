// BC_TRACE_FRAMES=<file>: append every /csh frame as one JSON line, so a user can send
// exactly what the server received (#68). Inbound payloads are decompressed; session
// keys, tokens and session-bound download URLs are redacted. Record data is NOT: the
// file holds whatever the pages showed, so it is opt-in and should be read before sharing.
import { appendFileSync } from 'node:fs';
import { decompressIfNeeded } from '../protocol/decompression.js';
import { redactValue } from './auth/saas/redact.js';

export function traceFrame(dir: 'out' | 'in', frame: unknown, file = process.env['BC_TRACE_FRAMES']): void {
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), dir, frame: redactValue(dir === 'in' ? expand(frame) : frame) }) + '\n');
  } catch {
    // Tracing must never break the session.
  }
}

/** Replace a compressed result / Message payload with its decompressed handler array. */
function expand(frame: unknown): unknown {
  if (!frame || typeof frame !== 'object') return frame;
  const msg = frame as Record<string, unknown>;
  const params = msg['params'];
  if (msg['method'] === 'Message' && Array.isArray(params) && params[0] && typeof params[0] === 'object') {
    const d = decompressIfNeeded(params[0]);
    return d.ok && d.value !== params[0] ? { ...msg, params: [{ ...(params[0] as object), compressedData: undefined, data: d.value }, ...params.slice(1)] } : frame;
  }
  const d = decompressIfNeeded(msg);
  if (!d.ok || d.value === msg) return frame;
  const { compressedResult: _r, compressedData: _d, ...rest } = msg;
  return { ...rest, result: d.value };
}
