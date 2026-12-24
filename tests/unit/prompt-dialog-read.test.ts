import { describe, it, expect, vi } from 'vitest';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { repeaters } from '../../src/protocol/form-views.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCEvent } from '../../src/protocol/types.js';

// BC adds a version history repeater to a Copilot prompt dialog (PageType 20), after its content:
// MappingHint "PromptHistory", no columns, not marked invisible (decompiled BC 29.2
// PromptDialogBuilder.BuildHistoryRepeater). bc_read_data took it for the dialog's list.

const DIALOG = '6C0';
const HISTORY = { t: 'rc', MappingHint: 'PromptHistory' };

function dialogTree(content: unknown[] = []) {
  return {
    t: 'lf', ServerId: DIALOG, PageType: 20, Caption: 'Generate with Copilot',
    Children: [
      { t: 'gc', Children: [{ t: 'sc', Caption: 'Request', DesignName: 'InputText', StringValue: 'Two series' }] },
      { t: 'gc', Children: [{ t: 'sc', Caption: 'Proposal', StringValue: '' }, ...content] },
      { t: 'gc', Children: [{ t: 'ac', Caption: 'Generate', SystemAction: 0, PromptAction: 3 }] },
      { t: 'gc', Children: [] },
      HISTORY,
      { t: 'ssc', MappingHint: 'PromptMessage' },
    ],
  };
}

function setup() {
  const session = { invoke: vi.fn() } as never;
  const logger = createNullLogger();
  const repo = new PageContextRepository();
  repo.create('pc:prompt', DIALOG);
  repo.applyToPage('pc:prompt', [{ type: 'FormCreated', formId: DIALOG, isReload: false, controlTree: dialogTree() } as BCEvent]);
  const read = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
  return { repo, read };
}

describe('bc_read_data on a Copilot prompt dialog', () => {
  it('returns its fields, not the history as rows', async () => {
    const r = await setup().read.execute({ pageContextId: 'pc:prompt' });
    if (!r.ok) throw r.error;
    expect(r.value.section.fields?.map(f => [f.name, f.value])).toEqual([['Request', 'Two series'], ['Proposal', '']]);
    expect(r.value.section.rows).toBeUndefined();
  });

  it.each([['caption', 'Request'], ['designName', 'InputText']] as const)('finds a field named in columns (keyBy %s)', async (keyBy, name) => {
    const r = await setup().read.execute({ pageContextId: 'pc:prompt', columns: [name], keyBy });
    if (!r.ok) throw r.error;
    expect(r.value.section.fields?.map(f => f.name)).toEqual([name]);
    expect(r.value.columnsNotFound).toBeUndefined();
  });

  it('still returns the fields, with their new values, once Generate added a version to the history', async () => {
    const { repo, read } = setup();
    repo.applyToPage('pc:prompt', [
      { type: 'DataLoaded', formId: DIALOG, controlPath: 'server:c[4]', currentRowOnly: false, rows: [{ t: 'DataRowInserted', DataRowInserted: [0, { bookmark: 'V1', cells: {} }] }] },
      { type: 'PropertyChanged', formId: DIALOG, controlPath: 'server:c[4]/cr', rowBookmark: 'V1', changes: {} },
      { type: 'PropertyChanged', formId: DIALOG, controlPath: 'server:c[1]/c[0]', changes: { StringValue: 'CUST, VEND' } },
    ] as unknown as BCEvent[]);
    const r = await read.execute({ pageContextId: 'pc:prompt' });
    if (!r.ok) throw r.error;
    expect(r.value.section.fields?.map(f => f.value)).toEqual(['Two series', 'CUST, VEND']);
    expect(r.value.section.rows).toBeUndefined();
  });

  it('only the history is left out: a list of the dialog itself stays', () => {
    const list = { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Code' }] };
    expect([...repeaters(buildFormTree(dialogTree([list]))).keys()]).toEqual(['server:c[1]/c[1]']);
  });
});
