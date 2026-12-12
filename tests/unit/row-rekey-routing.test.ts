// A part's row re-key rides on the host's formId with refFormId naming the part, like its
// rows (DataLoaded / RowDelta). Both host and part trees are rooted at `server:`, so the
// repeater path alone cannot tell them apart: the router must use refFormId.
import { describe, it, expect } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCEvent } from '../../src/protocol/types.js';

const list = (formId: string, caption: string) => ({
  t: 'lf', ServerId: formId, PageType: 1, Caption: caption,
  Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }] }],
});
const rows = (formId: string, ...bookmarks: string[]) => ({
  type: 'DataLoaded', formId, controlPath: 'server:c[0]', currentRowOnly: false,
  rows: bookmarks.map((bookmark, i) => ({ DataRowInserted: [i, { bookmark, cells: { no: bookmark } }] })),
}) as unknown as BCEvent;

describe('row re-key routing', () => {
  it('renames the part\'s row when refFormId names the part, leaving the host\'s rows alone', () => {
    const repo = new PageContextRepository();
    repo.create('pc:h', 'R');
    repo.applyToPage('pc:h', [
      { type: 'FormCreated', formId: 'R', isReload: false, controlTree: list('R', 'Host') } as BCEvent,
      { type: 'FormCreated', formId: 'L', parentFormId: 'R', controlTree: list('L', 'Lines') } as BCEvent,
      rows('R', 'H1', 'DraftRecord1'),
      rows('L', 'L1', 'DraftRecord1'),
    ]);
    repo.applyToPage('pc:h', [
      { type: 'BookmarkChanged', formId: 'R', refFormId: 'L', controlPath: 'server:c[0]', bookmark: 'K1', previousBookmark: 'DraftRecord1' },
    ]);
    const ctx = repo.get('pc:h')!;
    expect(ctx.forms.get('L')!.rows.get('server:c[0]')!.map(r => r.bookmark)).toEqual(['L1', 'K1']);
    expect(ctx.forms.get('R')!.rows.get('server:c[0]')!.map(r => r.bookmark)).toEqual(['H1', 'DraftRecord1']);
  });

  it('applies a part\'s rows sent on the host formId to the part, even when the host has a repeater at the same path', () => {
    const repo = new PageContextRepository();
    repo.create('pc:h', 'R');
    repo.applyToPage('pc:h', [
      { type: 'FormCreated', formId: 'R', isReload: false, controlTree: list('R', 'Host') } as BCEvent,
      { type: 'FormCreated', formId: 'L', parentFormId: 'R', controlTree: list('L', 'Lines') } as BCEvent,
      rows('R', 'H1'),
      { ...(rows('R', 'P1') as object), refFormId: 'L' } as BCEvent,
    ]);
    const ctx = repo.get('pc:h')!;
    expect(ctx.forms.get('R')!.rows.get('server:c[0]')!.map(r => r.bookmark)).toEqual(['H1']);
    expect(ctx.forms.get('L')!.rows.get('server:c[0]')!.map(r => r.bookmark)).toEqual(['P1']);
  });
});
