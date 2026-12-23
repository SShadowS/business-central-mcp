import { describe, it, expect, vi } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { ok, isOk } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { createNullLogger } from '../../src/core/logger.js';

// BC answers a call with the changes of every open form (one change set per observed root form),
// so a call on a dialog or card can carry new rows for the list behind it.

const row = (bookmark: string, name: string) => ({ bookmark, cells: { '1_c1': { stringValue: name } } });
const refresh = (...names: string[]): BCEvent => ({
  type: 'DataLoaded', formId: 'LIST', controlPath: 'server:c[0]', currentRowOnly: false,
  rows: names.map((n, i) => ({ DataRowInserted: [i, row(`B-${n}`, n)] })),
} as BCEvent);
const done = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as unknown as BCEvent;

function listAndCard(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('list', 'LIST');
  repo.applyToPage('list', [{
    type: 'FormCreated', formId: 'LIST', isReload: false,
    controlTree: { t: 'lf', ServerId: 'LIST', PageType: 1, Caption: 'Analyses', Children: [
      { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Name', ColumnBinder: { Name: '1_c1' } }] },
    ] },
  } as BCEvent, refresh('old')]);
  repo.create('card', 'CARD');
  repo.applyToPage('card', [{
    type: 'FormCreated', formId: 'CARD', isReload: false,
    controlTree: { t: 'lf', ServerId: 'CARD', PageType: 0, Caption: 'Card', Children: [
      { t: 'ac', Caption: 'Generate', SystemAction: 0 },
    ] },
  } as BCEvent]);
  return repo;
}

const names = (repo: PageContextRepository) => buildSection(repo.get('list')!, 'header')!.rows!.map(r => r.cells['Name']);

function sessionAnswering(events: BCEvent[]): BCSession {
  return { invoke: vi.fn(async () => ok(events)), removeOpenForm: vi.fn() } as unknown as BCSession;
}

describe('changes BC sends for another open page', () => {
  it('an action on a dialog or card refreshes the list behind it', async () => {
    const repo = listAndCard();
    const before = repo.get('list')!.generation;
    const cardBefore = repo.get('card')!.generation;
    const service = new ActionService(sessionAnswering([refresh('old', 'new'), done]), repo, createNullLogger());

    expect(isOk(await service.executeAction('card', 'Generate'))).toBe(true);

    expect(names(repo)).toEqual(['old', 'new']);
    expect(repo.get('list')!.generation).toBe(before + 1);
    expect(repo.get('card')!.generation).toBe(cardBefore);
  });

  it('closing a card refreshes the list behind it', async () => {
    const repo = listAndCard();
    const service = new PageService(sessionAnswering([refresh('old', 'new'), { type: 'FormClosed', formId: 'CARD' } as BCEvent, done]), repo, createNullLogger());

    expect(isOk(await service.closePage('card'))).toBe(true);

    expect(repo.get('card')).toBeUndefined();
    expect(names(repo)).toEqual(['old', 'new']);
  });

  it('a row a close brings is inserted once, also when the reply is applied again', async () => {
    const repo = listAndCard();
    const reply = [{ type: 'RowDelta', formId: 'LIST', controlPath: 'server:c[0]', op: 'insert', index: 1, bookmark: 'B-new', cells: row('B-new', 'new').cells } as unknown as BCEvent,
      { type: 'FormClosed', formId: 'CARD' } as BCEvent, done];
    const service = new PageService(sessionAnswering(reply), repo, createNullLogger());
    expect(isOk(await service.closePage('card'))).toBe(true);
    repo.applyEvents(reply);
    repo.applyToPage('list', reply);
    expect(names(repo)).toEqual(['old', 'new']);
  });

  it('a response replayed onto a page it opened does not put older rows back', () => {
    const repo = listAndCard();
    const reply = [refresh('first')];
    repo.applyToPage('list', reply);
    repo.applyToPage('list', [refresh('second')]);
    repo.applyToPage('card', reply);
    expect(names(repo)).toEqual(['second']);
  });

  it('a change for a form no page holds is still ignored', () => {
    const repo = listAndCard();
    const before = repo.get('card')!.generation;
    repo.applyToPage('card', [{ ...refresh('x'), formId: 'GHOST' } as BCEvent]);
    expect(repo.get('card')!.generation).toBe(before);
    expect(names(repo)).toEqual(['old']);
  });
});
