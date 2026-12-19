import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';

// #102: removing the claim's temp name right after link() lets a virus scanner
// that still holds it open leave the link pending delete, and Windows then
// refuses rename() over the entry (EPERM) for 10s and more, so settle threw.
// The claim keeps its temp name until settle/release replaces or drops the entry.
describe('OperationLedger claim temp file (#102)', () => {
  let dir: string;
  const tmps = () => readdirSync(join(dir, 'operations')).filter(n => n.endsWith('.tmp'));
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bcmcp-ledger-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('keeps the claim temp name until settle, then removes it', async () => {
    const ledger = new OperationLedger(dir);
    await ledger.claim('op', 'bc_write', 'd');
    expect(tmps()).toHaveLength(1);
    await ledger.settle('op', { status: 'unknown', replaySafe: false });
    expect(tmps()).toEqual([]);
    expect(await ledger.get('op')).toMatchObject({ status: 'unknown', replaySafe: false });
  });

  it('removes the claim temp name on release', async () => {
    const ledger = new OperationLedger(dir);
    await ledger.claim('op', 'bc_write', 'd');
    await ledger.release('op');
    expect(tmps()).toEqual([]);
    expect(await ledger.get('op')).toBeUndefined();
  });

  it('a losing claimer leaves no temp file behind', async () => {
    const a = new OperationLedger(dir);
    const b = new OperationLedger(dir);
    await a.claim('op', 'bc_write', 'd');
    expect(await b.claim('op', 'bc_write', 'd')).toMatchObject({ claimed: false });
    expect(tmps()).toHaveLength(1);
    await a.settle('op', { status: 'completed', replaySafe: true });
    expect(tmps()).toEqual([]);
  });
});
