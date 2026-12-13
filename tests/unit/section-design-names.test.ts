// #94: FactBox and subpage ids are built from captions, which follow the user's language
// (live cronus28: factbox:Details / factbox:Detaljer). With keyBy 'designName' they use the
// AL name of the part's page instead.
import { describe, it, expect, vi } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { buildAllSections, buildSection } from '../../src/protocol/section-dto.js';
import { resolveSectionId } from '../../src/protocol/section-resolver.js';
import { detectChangedSections } from '../../src/protocol/mutation-result.js';
import { createTargetDescriber } from '../../src/operations/target-descriptor.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const completed = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as BCEvent;
type Part = [formId: string, caption: string, designName: string | undefined, children?: unknown[], isSubForm?: boolean];
const DELETE = { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: true };

/** A card whose parts are `[formId, caption, designName]`. */
function page(parts: Part[]) {
  const repo = new PageContextRepository();
  repo.create('pc', 'ROOT');
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'ROOT', controlTree: { t: 'lf', ServerId: 'ROOT', PageType: 0, Children: [] } } as BCEvent]);
  for (const [formId, caption, designName, children = [{ t: 'sc', Caption: 'F', DesignName: 'F', Editable: true, StringValue: formId }], isSubForm = false] of parts) {
    repo.registerDiscoveredChildForm('pc', { serverId: formId, caption, isSubForm, isPart: true,
      controlTree: { t: 'lf', ServerId: formId, Caption: caption, ...(designName ? { DesignName: designName } : {}), IsPart: true, IsSubForm: isSubForm, Children: children } });
  }
  return repo;
}
const EN: Part[] = [['A', 'Details', 'Customer Details FactBox'], ['B', 'Customer Statistics', 'Customer Statistics FactBox'], ['C', 'Notes', 'system:notes'], ['D', 'Aged', 'Aged Acc. Receivable', [], true]];
const DA: Part[] = [['A', 'Detaljer', 'Customer Details FactBox'], ['B', 'Debitorstatistik', 'Customer Statistics FactBox'], ['C', 'Noter', 'system:notes'], ['D', 'Alder', 'Aged Acc. Receivable', [], true]];
const ids = (repo: PageContextRepository, keyBy?: 'designName') => buildAllSections(repo.get('pc')!, keyBy).map(s => s.sectionId);
const resolve = (repo: PageContextRepository, id: string, keyBy?: 'designName') => { const r = resolveSectionId(repo.get('pc'), id, keyBy); return r.ok ? r.value : r.error; };

describe('section ids by design name', () => {
  it('are the same in two languages; header stays, the default keeps captions', () => {
    const design = ['header', 'subpage:Aged Acc. Receivable', 'factbox:Customer Details FactBox', 'factbox:Customer Statistics FactBox', 'factbox:system:notes'];
    expect(ids(page(EN), 'designName')).toEqual(design);
    expect(ids(page(DA), 'designName')).toEqual(design);
    expect(ids(page(DA))).toEqual(['header', 'subpage:Alder', 'factbox:Detaljer', 'factbox:Debitorstatistik', 'factbox:Noter']);
  });

  it('every reported id resolves back to its own part, repeated and unnamed ones too', () => {
    const repo = page([['U', 'Twin', undefined], ['A', 'One', 'Twin'], ['B', 'Two', 'Twin'], ['E', 'Plain', undefined]]);
    expect(ids(repo, 'designName')).toEqual(['header', 'factbox:Twin#3', 'factbox:Twin', 'factbox:Twin#2', 'factbox:Plain']);
    expect(['factbox:Twin', 'factbox:Twin#2', 'factbox:Twin#3', 'factbox:Plain', 'header'].map(i => resolve(repo, i, 'designName')))
      .toEqual(['factbox:One', 'factbox:Two', 'factbox:Twin', 'factbox:Plain', 'header']);
  });

  it('one part named like another part\'s caption: each name space finds its own', () => {
    const repo = page([['A', 'Details', 'Stats'], ['B', 'Stats', 'Details']]);
    expect(resolve(repo, 'factbox:Details', 'designName')).toBe('factbox:Stats');
    expect(resolve(repo, 'factbox:Details')).toBe('factbox:Details');
  });

  it('a caption id is refused with keyBy, naming the design ids; without keyBy a design id is accepted', () => {
    const repo = page(EN);
    expect(resolve(repo, 'factbox:Details', 'designName')).toMatchObject({ code: 'SECTION_NOT_FOUND', message: expect.stringContaining('factbox:Customer Details FactBox') });
    expect(resolve(repo, 'factbox:Customer Details FactBox')).toBe('factbox:Details');
    expect(resolve(repo, 'nope')).toBe('nope');
  });

  it('a closed section is refused', () => {
    const repo = page(EN);
    repo.invalidateSection('pc', 'factbox:Details');
    expect(resolve(repo, 'factbox:Customer Details FactBox', 'designName')).toMatchObject({ code: 'SECTION_NOT_FOUND', message: expect.stringContaining('no longer available') });
  });
});

describe('design-named sections through the tools', () => {
  const D = 'factbox:Customer Details FactBox';
  const session = (events: BCEvent[] = [completed]) => ({ invoke: vi.fn(async (_i: Record<string, unknown>) => ok(events)), removeOpenForm: vi.fn() });
  const exec = (repo: PageContextRepository, s: ReturnType<typeof session>) => new ExecuteActionOperation(
    new ActionService(s as never, repo, logger as never), repo, new NavigationService(s as never, repo, logger as never),
    { capture: async () => ({ downloads: [], externalUris: [] }) } as never, 100);

  it('bc_read_data reads the part and reports the id it was asked for', async () => {
    const repo = page(DA);
    const read = new ReadDataOperation(new DataService(session() as never, repo, logger as never), { activeFilters: () => [] } as never, { currentSort: () => null } as never, repo);
    const r = await read.execute({ pageContextId: 'pc', section: D, keyBy: 'designName' });
    expect(r.ok && [r.value.section.sectionId, r.value.section.fields?.[0]?.value]).toEqual([D, 'A']);
    const bad = await read.execute({ pageContextId: 'pc', section: 'factbox:Detaljer', keyBy: 'designName' });
    expect(!bad.ok && bad.error.code).toBe('SECTION_NOT_FOUND');
  });

  it('bc_write_data writes to that part, names it in changedSections, and refuses a caption id with nothing sent', async () => {
    const repo = page(DA);
    const s = session([completed, { type: 'PropertyChanged', formId: 'A', controlPath: 'server:c[0]', changes: { StringValue: 'x' } } as BCEvent]);
    const write = new WriteDataOperation(new DataService(s as never, repo, logger as never), repo);
    const bad = await write.execute({ pageContextId: 'pc', section: 'factbox:Detaljer', fields: { F: 'x' }, keyBy: 'designName' });
    expect(!bad.ok && bad.error.code).toBe('SECTION_NOT_FOUND');
    expect(s.invoke).not.toHaveBeenCalled();
    const r = await write.execute({ pageContextId: 'pc', section: D, fields: { F: 'x' }, keyBy: 'designName' });
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ type: 'SaveValue', formId: 'A' });
    expect(r.ok && r.value.changedSections).toEqual([D]);
  });

  it('bc_execute_action acts on that part, and its "exists in section" hint uses the same ids', async () => {
    const repo = page([['A', 'Detaljer', 'Customer Details FactBox', [DELETE, { t: 'ac', Caption: 'Run', SystemAction: 0 }]], ['B', 'Stats', 'Statistics FactBox']]);
    const s = session();
    const r = await exec(repo, s).execute({ pageContextId: 'pc', action: 'Delete', section: D, keyBy: 'designName' });
    expect(r.ok).toBe(true);
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ type: 'InvokeAction', formId: 'A' });
    const miss = await exec(repo, s).execute({ pageContextId: 'pc', action: 'Run', section: 'factbox:Statistics FactBox', keyBy: 'designName' });
    expect(!miss.ok && miss.error.message).toContain(`Use section: '${D}'`);
  });

  it('bc_navigate selects a row in that part', async () => {
    const repo = page([['A', 'Liste', 'My List Part', [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] }]]]);
    repo.seedRepeaterRows('pc', 'A', 'server:c[0]', [{ bookmark: 'R1', cells: {} }]);
    const s = session();
    const nav = new NavigationService(s as never, repo, logger as never);
    expect((await nav.selectRow('pc', 'R1', 'factbox:My List Part', 'designName')).ok).toBe(true);
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ type: 'SetCurrentRow', formId: 'A', key: 'R1' });
    expect((await nav.drillDown('pc', 'R1', 'factbox:Liste', 'designName')).ok).toBe(false);
    expect(s.invoke).toHaveBeenCalledTimes(1);
  });

  it('the ledger records the design id, which a session in another language resolves', () => {
    const target = createTargetDescriber(page(EN), () => 'CRONUS')({ pageContextId: 'pc', section: D, keyBy: 'designName', fields: { F: 'x' } });
    expect(target.section?.sectionId).toBe(D);
    expect(target.fields).toEqual({ F: 'A' });
    const danish = page(DA);
    expect(buildSection(danish.get('pc')!, resolve(danish, D, 'designName') as string, 'designName')?.sectionId).toBe(D);
  });

  it('detectChangedSections without keyBy keeps the caption ids', () => {
    expect(detectChangedSections(page(DA).get('pc')!, [{ type: 'PropertyChanged', formId: 'B', controlPath: 'server:', changes: {} } as BCEvent])).toEqual(['factbox:Debitorstatistik']);
  });
});
