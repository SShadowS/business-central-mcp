import { describe, it, expect } from 'vitest';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { traceFrame } from '../../src/connection/frame-trace.js';

describe('traceFrame (BC_TRACE_FRAMES)', () => {
  it('writes decompressed inbound frames and redacts session data', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'trace-')), 'frames.jsonl');
    const handlers = [{ handlerType: 'DN.CallbackResponseProperties', parameters: [{ SessionKey: 'sk1', Uri: 'x/DynamicFileHandler.axd?form=1&sessionid=abc&fid=9' }] }];
    traceFrame('out', { method: 'OpenSession', params: [{ ServerSessionId: 'sid' }] }, file);
    traceFrame('in', { id: '1', result: { compressedResult: gzipSync(JSON.stringify(handlers)).toString('base64') } }, file);
    // Live BC28 shape: compressedResult at the top level.
    traceFrame('in', { jsonrpc: '2.0', id: '3', compressedResult: gzipSync('[{"handlerType":"x"}]').toString('base64') }, file);
    traceFrame('in', { id: '2' }, undefined); // tracing off: nothing written

    const lines = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[2].frame).toEqual({ jsonrpc: '2.0', id: '3', result: [{ handlerType: 'x' }] });
    expect(lines[0].frame.params[0].ServerSessionId).toBe('[redacted]');
    const p = lines[1].frame.result[0].parameters[0];
    expect(p.SessionKey).toBe('[redacted]');
    expect(p.Uri).toBe('x/DynamicFileHandler.axd?form=1&sessionid=[redacted]&fid=[redacted]');
  });
});
