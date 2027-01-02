// Two tool calls at once. Selecting a row and acting on it are two requests, and a second call's
// selection went out between them: a value was stored in the wrong record and reported as
// confirmed, a Delete hit the wrong one (live, BC Online 29.2).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { err, ok } from '../../src/core/result.js';
import { ConnectionError } from '../../src/core/errors.js';
import { createGate } from '../../src/mcp/lazy-tools.js';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';
import type { ToolDefinition } from '../../src/mcp/tool-registry.js';
import { change, quietLogger, raise, sessionRig, type Answer, type Interaction } from '../helpers/session-rig.js';

/** A list page over a small table. As in BC, an action or a cell write goes to the current row. */
function table(intercept: (i: Interaction, ...rest: Parameters<Answer> extends [unknown, ...infer R] ? R : never) => unknown[] | undefined | 'usual' = () => 'usual') {
  const stored: Record<string, string> = { B1: 'one', B2: 'two', B3: 'three' };
  const deleted: string[] = [];
  let current = 'B1';
  let forms = 0;
  const answer: Answer = (i, ...rest) => {
    const special = intercept(i, ...rest);
    if (special !== 'usual') return special;
    if (i.interactionName === 'OpenForm') {
      const id = `LIST${++forms}`;
      return [raise('FormToShow', {
        t: 'lf', ServerId: id, PageType: 1, Caption: 'Terms', Children: [
          { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Description', ColumnBinder: { Name: 'c1' } }], Data: { CurrentBookmark: current } },
          { t: 'ac', Caption: 'Delete', SystemAction: 20 },
        ],
      }), {
        handlerType: 'DN.LogicalClientChangeHandler',
        parameters: [id, [{
          t: 'DataRefreshChange', ControlReference: { controlPath: 'server:c[0]', formId: id },
          RowChanges: Object.entries(stored).map(([bookmark, v], n) => ({ DataRowInserted: [n, { bookmark, cells: { c1: { stringValue: v } } }] })),
        }]],
      }];
    }
    if (i.interactionName.startsWith('SetCurrentRow')) {
      current = i.params['key'] as string;
      return [change(i.formId, 'server:c[0]', { 'Data.CurrentBookmark': current })];
    }
    if (i.interactionName === 'SaveValue') {
      stored[current] = i.params['newValue'] as string;
      return [change(i.formId, i.controlPath, { StringValue: stored[current] })];
    }
    if (i.interactionName === 'InvokeAction' && i.params['systemAction'] === 20) {
      deleted.push(current);
      return [raise('MessageToShow', { Text: 'deleted' })];
    }
    return [];
  };
  return { stored, deleted, answer };
}

describe('two calls at once on one page', () => {
  it('writes each value to its own record', async () => {
    const t = table();
    const rig = sessionRig(t.answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
    const write = (bookmark: string, value: string) => rig.call('bc_write_data', { pageContextId, bookmark, fields: { Description: value } });
    const both = await Promise.all([write('B1', 'for B1'), write('B2', 'for B2')]);
    expect(both.map(r => r.results[0].status)).toEqual(['confirmed', 'confirmed']);
    expect(t.stored).toEqual({ B1: 'for B1', B2: 'for B2', B3: 'three' });
  });

  it('runs Delete on the row it names while another call selects one', async () => {
    const t = table();
    const rig = sessionRig(t.answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
    await Promise.all([
      rig.call('bc_execute_action', { pageContextId, bookmark: 'B1', action: 'Delete' }),
      rig.call('bc_navigate', { pageContextId, bookmark: 'B2', action: 'select' }),
    ]);
    expect(t.deleted).toEqual(['B1']);
  });

  it('keeps an MCP call and a REST call apart too', async () => {
    const t = table();
    const rig = sessionRig(t.answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
    const [, rest] = await Promise.all([
      rig.call('bc_write_data', { pageContextId, bookmark: 'B1', fields: { Description: 'mcp' } }),
      rig.rest('pages/write', { pageContextId, bookmark: 'B2', fields: { Description: 'rest' } }),
    ]);
    expect(rest.status).toBe(200);
    expect(t.stored).toEqual({ B1: 'mcp', B2: 'rest', B3: 'three' });
  });

  it('checks expectedStateVersion when it is the call\'s turn', async () => {
    const t = table();
    const rig = sessionRig(t.answer);
    const { pageContextId, stateVersion } = await rig.call('bc_open_page', { pageId: 4 });
    const write = (bookmark: string) => rig.call('bc_write_data', { pageContextId, bookmark, fields: { Description: 'new' }, expectedStateVersion: stateVersion });
    const [first, second] = await Promise.all([write('B2'), write('B3')]);
    expect(first.allSucceeded).toBe(true);
    expect(second.error.code).toBe('STALE_CONTEXT');
    expect(t.stored['B3']).toBe('three');
  });
});

describe('the line of calls', () => {
  const tool = (name: string, execute: ToolDefinition['execute'], extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
    name, description: name, inputSchema: {}, zodSchema: z.object({}), annotations: { readOnlyHint: true, openWorldHint: false }, execute, ...extra,
  });

  it('serves calls in the order they came, and goes on after one that throws', async () => {
    const order: string[] = [];
    const extraTools = ['a', 'b', 'c'].map((n, i) => tool(n, async () => {
      await new Promise(r => setTimeout(r, 15 - 5 * i));
      order.push(n);
      if (n === 'a') throw new Error('boom');
      return ok({});
    }));
    const rig = sessionRig(() => [], { extraTools });
    const [a] = await Promise.all([rig.call('a', {}), rig.call('b', {}), rig.call('c', {})]);
    expect(a.error.message).toBe('boom');
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('does not hold up a tool that needs no session', async () => {
    let finish = (): void => {};
    const slowDone = new Promise(r => { finish = () => r(ok({ slow: true })); });
    const extraTools = [
      tool('slow', () => slowDone),
      tool('free', async () => ok({ free: true }), { sessionIndependent: true }),
    ];
    const rig = sessionRig(() => [], { extraTools });
    const slow = rig.call('slow', {});
    expect(await rig.call('free', {})).toEqual({ free: true });
    finish();
    expect(await slow).toEqual({ slow: true });
  });

  it('answers every waiting call with the one failed connect instead of a retry round each', async () => {
    const rig = sessionRig(() => [], { create: () => err(new ConnectionError('refused')) });
    const answers = await Promise.all([1, 2, 3].map(() => rig.call('bc_open_page', { pageId: 4 })));
    expect(answers.map(a => a.error.message)).toEqual(['refused', 'refused', 'refused']);
    expect(rig.create).toHaveBeenCalledTimes(5); // one round: the first try and four retries
    await rig.call('bc_open_page', { pageId: 4 }); // a later call tries again
    expect(rig.create).toHaveBeenCalledTimes(10);
  });
});

describe('a session lost while a call waits', () => {
  // The first write's SaveValue takes the connection down.
  const cutOnSave = () => table((i, _req, server, session) => {
    if (session !== 1 || i.interactionName !== 'SaveValue') return 'usual';
    server.drop();
    return undefined;
  });

  it('answers SESSION_LOST for a page that is gone, with nothing sent for it', async () => {
    const rig = sessionRig(cutOnSave().answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
    const write = (bookmark: string) => rig.call('bc_write_data', { pageContextId, bookmark, fields: { Description: 'x' } });
    const [first, second] = await Promise.all([write('B1'), write('B2')]);
    expect(first.error.code).toBe('SESSION_LOST');
    expect(second.error).toMatchObject({ code: 'SESSION_LOST', retryable: true, details: { impactedPageContextIds: [pageContextId], company: 'CRONUS' } });
    expect(second.error.message).toContain('Nothing was sent for this call');
    expect(rig.sent.filter(i => i.session === 2)).toEqual([]);
    // Later calls are told that the page is closed, as before.
    expect((await write('B2')).error.code).toBe('PAGE_CONTEXT_NOT_FOUND');
  });

  it('runs a waiting call that needs no page in the new session', async () => {
    const rig = sessionRig(cutOnSave().answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
    const [, opened] = await Promise.all([
      rig.call('bc_write_data', { pageContextId, bookmark: 'B1', fields: { Description: 'x' } }),
      rig.call('bc_open_page', { pageId: 4 }),
    ]);
    expect(opened.caption).toBe('Terms');
  });

  describe('with operationId', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bcmcp-overlap-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('frees the id of the call that sent nothing, and keeps the other one in doubt', async () => {
      const ledger = new OperationLedger(dir);
      const rig = sessionRig(cutOnSave().answer, { gate: (repo, mgr) => createGate(ledger, quietLogger() as never, repo, mgr) });
      const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
      const write = (bookmark: string) => rig.call('bc_write_data', { pageContextId, bookmark, fields: { Description: 'x' }, operationId: `op-${bookmark}` });
      const answers = await Promise.all([write('B1'), write('B2')]);
      const entries = await Promise.all(['op-B1', 'op-B2'].map(id => ledger.get(id)));
      // The ids are claimed on disk first, so either call can be the one that runs.
      expect(entries.map(e => e?.status).sort()).toEqual(['unknown', undefined]);
      for (const [n, a] of answers.entries()) {
        expect(a.error.code).toBe('SESSION_LOST');
        expect(a.error.details.replaySafe).toBe(entries[n] ? false : undefined);
      }
    });

    it('does not count the reconnect\'s own frames as the call\'s', async () => {
      const ledger = new OperationLedger(dir);
      const t = table();
      const rig = sessionRig(t.answer, { gate: (repo, mgr) => createGate(ledger, quietLogger() as never, repo, mgr) });
      const { pageContextId } = await rig.call('bc_open_page', { pageId: 4 });
      await rig.call('bc_switch_company', { companyName: 'Other' }); // so the reconnect sends a switch back
      rig.sessionManager.currentSession!.close();
      const lost = await rig.call('bc_write_data', { pageContextId, bookmark: 'B1', fields: { Description: 'x' }, operationId: 'op-1' });
      expect(lost.error).toMatchObject({ code: 'SESSION_LOST', details: { company: 'Other' } });
      expect(rig.names().filter(n => n === 'OpenSession')).toHaveLength(2);
      expect(await ledger.get('op-1')).toBeUndefined();
    });
  });
});

describe('a page opened while the company is switched', () => {
  const PART = { t: 'lf', ServerId: 'PART', Caption: 'Details', IsPart: true, Children: [{ t: 'sc', Caption: 'Balance', StringValue: '0' }] };
  const answer: Answer = i => (i.interactionName === 'OpenForm'
    ? [raise('FormToShow', { t: 'lf', ServerId: 'CARD', PageType: 0, Caption: 'Card', Children: [{ t: 'fhc', Children: [PART] }] })] : []);

  it('sends no request for the old company\'s forms to the new one', async () => {
    // Live: a request for a form BC does not have makes it open every later lookup closed.
    const rig = sessionRig(answer);
    const [opened, switched] = await Promise.all([
      rig.call('bc_open_page', { pageId: 21 }),
      rig.call('bc_switch_company', { companyName: 'Other' }),
    ]);
    expect(rig.names()).toEqual(['OpenForm', 'LoadForm', 'OpenSession']);
    expect(switched.invalidatedPageContextIds).toEqual([opened.pageContextId]);
  });

  it('tells a call that waited for the switch to open its page again', async () => {
    const rig = sessionRig(answer);
    const { pageContextId } = await rig.call('bc_open_page', { pageId: 21 });
    const [, read] = await Promise.all([
      rig.call('bc_switch_company', { companyName: 'Other' }),
      rig.call('bc_read_data', { pageContextId }),
    ]);
    expect(read.error.code).toBe('PAGE_CONTEXT_NOT_FOUND');
    expect(read.nextSteps[0]).toContain('Open the page again');
  });
});
