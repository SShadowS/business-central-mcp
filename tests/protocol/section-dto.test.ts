// tests/protocol/section-dto.test.ts
import { describe, it, expect } from 'vitest';
import type { Section, SectionField, SectionAction, SectionRow } from '../../src/protocol/section-dto.js';
import { buildSection, buildAllSections } from '../../src/protocol/section-dto.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import type { PageContext } from '../../src/protocol/page-context.js';
import type { FormState } from '../../src/protocol/form-state.js';
import type { SectionDescriptor } from '../../src/protocol/section-resolver.js';
import type { RepeaterRow } from '../../src/protocol/types.js';

function makeFormState(formId: string, raw: unknown): FormState & { rows: Map<string, readonly RepeaterRow[]> } {
  return { formId, root: buildFormTree(raw), rows: new Map() };
}

function makeCtx(opts: {
  forms: Map<string, FormState>;
  sections: Map<string, SectionDescriptor>;
  rootFormId: string;
}): PageContext {
  return {
    pageContextId: 'pc:1',
    rootFormId: opts.rootFormId,
    pageType: 'Card',
    caption: 'Test Page',
    forms: opts.forms,
    sections: opts.sections,
    dialogs: [],
    ownedFormIds: [opts.rootFormId],
    generation: 0,
    isModal: false,
  };
}

describe('Section DTO shape', () => {
  it('exposes the documented top-level fields', () => {
    const s: Section = {
      sectionId: 'header',
      kind: 'header',
      caption: 'Customer',
      fields: [],
      actions: [],
    };
    expect(s.sectionId).toBe('header');
    expect(s.kind).toBe('header');
  });

  it('SectionField carries name, value, editable, type', () => {
    const f: SectionField = { name: 'No.', value: '10000', editable: false, type: 'text' };
    expect(f.name).toBe('No.');
  });

  it('SectionAction carries name and systemAction (only enabled actions are listed)', () => {
    const a: SectionAction = { name: 'Post', systemAction: 0 };
    expect(a.systemAction).toBe(0);
  });

  it('SectionRow carries bookmark and cells', () => {
    const r: SectionRow = { bookmark: 'BMK1', cells: { 'No.': '10000' } };
    expect(r.bookmark).toBe('BMK1');
  });
});

describe('buildSection', () => {
  it('builds a header section with visible captioned fields', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Customer',
      Children: [
        { t: 'sc', Caption: 'No.', StringValue: '10000', Visible: true, Editable: false },
        { t: 'sc', Caption: 'Name', StringValue: 'Contoso', Visible: true, Editable: true },
        { t: 'sc', Caption: 'Hidden', StringValue: 'x', Visible: false, Editable: false },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map<string, SectionDescriptor>([['header', {
        sectionId: 'header', kind: 'header', caption: 'Customer',
        formId: 'root', valid: true,
      }]]),
    });
    const section = buildSection(ctx, 'header');
    expect(section).not.toBeNull();
    expect(section!.kind).toBe('header');
    expect(section!.fields).toHaveLength(2);
    expect(section!.fields![0]).toMatchObject({ name: 'No.', value: '10000', editable: false });
    expect(section!.rows).toBeUndefined();
  });

  it('marks isLookup and lookupCustom from the field LookupAction', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Customer',
      Children: [
        // Browseable lookup: CanShowSimpleLookup=true -> isLookup, no lookupCustom.
        {
          t: 'sc', Caption: 'Salesperson Code', Visible: true, Editable: true,
          LookupAction: { t: 'lookac', SystemAction: 110, CanShowSimpleLookup: true },
        },
        // Custom AL OnLookup: CanShowSimpleLookup=false -> isLookup AND lookupCustom.
        {
          t: 'sc', Caption: 'Item No.', Visible: true, Editable: true,
          LookupAction: { t: 'lookac', SystemAction: 110, CanShowSimpleLookup: false },
        },
        // Plain field: neither flag.
        { t: 'sc', Caption: 'Name', Visible: true, Editable: true },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map<string, SectionDescriptor>([['header', {
        sectionId: 'header', kind: 'header', caption: 'Customer',
        formId: 'root', valid: true,
      }]]),
    });
    const section = buildSection(ctx, 'header');
    const byName = (n: string) => section!.fields!.find(f => f.name === n)!;

    expect(byName('Salesperson Code').isLookup).toBe(true);
    expect(byName('Salesperson Code').lookupCustom).toBeUndefined();

    expect(byName('Item No.').isLookup).toBe(true);
    expect(byName('Item No.').lookupCustom).toBe(true);

    expect(byName('Name').isLookup).toBeUndefined();
    expect(byName('Name').lookupCustom).toBeUndefined();
  });

  it('builds a lines section with rows but no fields', () => {
    const child = {
      t: 'lf', ServerId: 'child', PageType: 1, Caption: 'Lines',
      Children: [{
        t: 'rc',
        Columns: [
          { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '37.1' },
          { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'c2' }, ColumnBinderPath: '37.5' },
        ],
      }],
    };
    const childForm = makeFormState('child', child);
    childForm.rows.set('server:c[0]', [
      { bookmark: 'BMK1', cells: { 'No.': 'ITEM1', 'Quantity': '5' } },
    ]);

    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([
        ['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 5, Children: [] })],
        ['child', childForm],
      ]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'Sales Order', formId: 'root', valid: true }],
        ['lines', {
          sectionId: 'lines', kind: 'lines', caption: 'Lines',
          formId: 'child', repeaterControlPath: 'server:c[0]', valid: true,
        }],
      ]),
    });
    const section = buildSection(ctx, 'lines');
    expect(section!.kind).toBe('lines');
    expect(section!.rows).toEqual([
      { bookmark: 'BMK1', cells: { 'No.': 'ITEM1', 'Quantity': '5' } },
    ]);
    expect(section!.fields).toBeUndefined();
  });

  it('returns null for an invalid sectionId', () => {
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Children: [] })]]),
      sections: new Map(),
    });
    expect(buildSection(ctx, 'nonexistent')).toBeNull();
  });

  it('rows section remaps columnBinderName keys to captions', () => {
    const child = {
      t: 'lf', ServerId: 'child', PageType: 1, Caption: 'Lines',
      Children: [{
        t: 'rc',
        Columns: [
          { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '37.1' },
          { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'c2' }, ColumnBinderPath: '37.5' },
        ],
      }],
    };
    const childForm = makeFormState('child', child);
    childForm.rows.set('server:c[0]', [
      { bookmark: 'BMK1', cells: { c1: 'ITEM1', c2: '5' } },
    ]);
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([
        ['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 5, Children: [] })],
        ['child', childForm],
      ]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'X', formId: 'root', valid: true }],
        ['lines', { sectionId: 'lines', kind: 'lines', caption: 'Lines', formId: 'child', repeaterControlPath: 'server:c[0]', valid: true }],
      ]),
    });
    const section = buildSection(ctx, 'lines');
    expect(section!.rows![0]!.cells).toEqual({ 'No.': 'ITEM1', 'Quantity': '5' });
  });

  // Raw cells as BC sends them (live cronus29 2026-11-24, page 22 + Sales Order lines).
  function linesCtx(rows: RepeaterRow[]): PageContext {
    const child = {
      t: 'lf', ServerId: 'child', PageType: 1, Caption: 'Lines',
      Children: [{ t: 'rc', Columns: [
        { t: 'rcc', Caption: 'Image', ColumnBinder: { Name: 'img' } },
        { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' } },
        { t: 'rcc', Caption: 'Quantity Shipped', ColumnBinder: { Name: 'shp' } },
        { t: 'rcc', Caption: 'Blocked', ColumnBinder: { Name: 'blk' } },
        { t: 'rcc', Caption: 'Description', ColumnBinder: { Name: 'dsc' } },
      ] }],
    };
    const childForm = makeFormState('child', child);
    childForm.rows.set('server:c[0]', rows);
    return makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([
        ['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 5, Children: [] })],
        ['child', childForm],
      ]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'X', formId: 'root', valid: true }],
        ['lines', { sectionId: 'lines', kind: 'lines', caption: 'Lines', formId: 'child', repeaterControlPath: 'server:c[0]', valid: true }],
      ]),
    });
  }
  const realLine: RepeaterRow = { bookmark: 'BM1', cells: {
    img: { type: 'image', objectValue: 'd11abb61', stringValue: 'd11abb61', source: 'img?sessionid=X' },
    qty: { objectValue: 1, stringValue: '1', showMandatory: true },
    shp: { objectValue: 0 },
    blk: { type: 'selection', objectValue: false },
    dsc: { stringValue: '' },
  } };
  const draft = (n: number): RepeaterRow => ({ bookmark: `DraftRecord${n}`, cells: { qty: { showMandatory: true }, shp: {}, blk: { editable: false } } });

  it('every cell is a display string or null; image cells are dropped', () => {
    const cells = buildSection(linesCtx([realLine]), 'lines')!.rows![0]!.cells;
    expect(cells).toEqual({ 'Quantity': '1', 'Quantity Shipped': '0', 'Blocked': 'No', 'Description': null });
  });

  it('empty DraftRecord rows collapse into newRowBookmark', () => {
    const s = buildSection(linesCtx([realLine, draft(1), draft(2), draft(3)]), 'lines')!;
    expect(s.rows!.map(r => r.bookmark)).toEqual(['BM1']);
    expect(s.newRowBookmark).toBe('DraftRecord1');
  });

  it('a document with no real lines still offers newRowBookmark', () => {
    const s = buildSection(linesCtx([draft(7), draft(8)]), 'lines')!;
    expect(s.rows).toEqual([]);
    expect(s.newRowBookmark).toBe('DraftRecord7');
  });

  it('a DraftRecord row the agent has filled stays a row', () => {
    const filled: RepeaterRow = { bookmark: 'DraftRecord9', cells: { dsc: { stringValue: 'New line' } } };
    const s = buildSection(linesCtx([filled, draft(10)]), 'lines')!;
    expect(s.rows!.map(r => r.bookmark)).toEqual(['DraftRecord9']);
    expect(s.newRowBookmark).toBe('DraftRecord10');
  });

  // Recorded flow 2026-11-24: bc_read_data { tab: "General" } worked, but no payload named a tab.
  it('a card header lists its tabs and tags each field with its tab', () => {
    const card = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Customer Card',
      Children: [
        { t: 'gc', Caption: 'General', Children: [{ t: 'sc', Caption: 'Name', Editable: true, Visible: true, StringValue: 'Contoso' }] },
        { t: 'gc', Caption: 'Invoicing', Children: [{ t: 'gc', Children: [{ t: 'sc', Caption: 'VAT Registration No.', Editable: true, Visible: true }] }] },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([['root', makeFormState('root', card)]]),
      sections: new Map<string, SectionDescriptor>([['header', { sectionId: 'header', kind: 'header', caption: 'Customer Card', formId: 'root', valid: true }]]),
    });
    const s = buildSection(ctx, 'header')!;
    expect(s.tabs).toEqual(['General', 'Invoicing']);
    expect(s.fields!.map(f => [f.name, f.tab])).toEqual([['Name', 'General'], ['VAT Registration No.', 'Invoicing']]);
  });

  // Recorded flow 2026-11-24: wire codes as field types ("sc", "ssc"), a list header captioned
  // "Header", chart add-in hosts as empty captionless fields, cue groups named "Control2".
  function cardCtx(children: unknown[]): PageContext {
    return makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Customer Card', Children: children })]]),
      sections: new Map<string, SectionDescriptor>([['header', { sectionId: 'header', kind: 'header', caption: 'Header', formId: 'root', valid: true }]]),
    });
  }

  it('field types are readable names, not wire codes', () => {
    const s = buildSection(cardCtx([
      { t: 'sc', Caption: 'Name', Visible: true, StringValue: 'A' },
      { t: 'dc', Caption: 'Balance', Visible: true, StringValue: '1.00' },
      { t: 'bc', Caption: 'Blocked', Visible: true, StringValue: 'No' },
      { t: 'dtc', Caption: 'Created', Visible: true, StringValue: '1/1/2026' },
      { t: 'i32c', Caption: 'Count', Visible: true, StringValue: '3' },
      { t: 'sec', Caption: 'Type', Visible: true, StringValue: 'Item' },
      { t: 'pc', Caption: 'Progress', Visible: true, StringValue: '50' },
      { t: 'ssc', Caption: 'Note', Visible: true, StringValue: 'Read me' },
    ]), 'header')!;
    expect(s.fields!.map(f => f.type)).toEqual(['text', 'decimal', 'boolean', 'datetime', 'integer', 'option', 'progress', 'static']);
  });

  // Live cronus28: "Job Timeout" (Duration) on Job Queue Entry Card 673 arrived as `tsc` and was
  // in no section. Nav.Client.Builder makes a control type of its own for each of these.
  it('shows Duration, BigInteger, GUID, Char and Byte fields', () => {
    const s = buildSection(cardCtx([
      { t: 'tsc', Caption: 'Job Timeout', Editable: false, StringValue: '12 hours', TableFieldNo: 54 },
      { t: 'i64c', Caption: 'Entry No.', StringValue: '9007199254740993' },
      { t: 'guc', Caption: 'ID', StringValue: '{6C3F0B8E-4F49-4B49-9A49-0049C0DE4949}' },
      { t: 'chc', Caption: 'Letter', StringValue: 'A' },
      { t: 'byc', Caption: 'Level', StringValue: '7' },
    ]), 'header')!;
    expect(s.fields!.map(f => [f.name, f.type, f.value])).toEqual([
      ['Job Timeout', 'duration', '12 hours'],
      ['Entry No.', 'integer', '9007199254740993'],
      ['ID', 'guid', '{6C3F0B8E-4F49-4B49-9A49-0049C0DE4949}'],
      ['Letter', 'text', 'A'],
      ['Level', 'integer', '7'],
    ]);
  });

  it('the header section carries the page caption', () => {
    expect(buildSection(cardCtx([]), 'header')!.caption).toBe('Test Page');
  });

  it('drops captionless read-only empty fields (chart add-in hosts), keeps captionless inputs', () => {
    const s = buildSection(cardCtx([
      { t: 'sc', DesignName: 'StatusText', Visible: true, Editable: false, StringValue: '' },
      { t: 'ssc', DesignName: 'BusinessChart', Visible: true, Editable: false },
      { t: 'sc', DesignName: 'SearchBox', Visible: true, Editable: true },
    ]), 'header')!;
    expect(s.fields!.map(f => f.name)).toEqual(['SearchBox']);
  });

  // Payload re-review 2026-11-24: parts showed tabs like ["Control23"] (design names of
  // groups, not FastTabs). Tabs belong to the page itself.
  it('a part section carries no tabs and no field tab', () => {
    const part = { t: 'lf', ServerId: 'P', PageType: 3, Caption: 'Sales History', Children: [
      { t: 'gc', Caption: 'Control23', Children: [{ t: 'sc', Caption: 'Orders', Visible: true, StringValue: '3' }] },
    ] };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map<string, FormState>([
        ['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Children: [] })],
        ['P', makeFormState('P', part)],
      ]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'X', formId: 'root', valid: true }],
        ['factbox:Sales History', { sectionId: 'factbox:Sales History', kind: 'factbox', caption: 'Sales History', formId: 'P', valid: true }],
      ]),
    });
    const s = buildSection(ctx, 'factbox:Sales History')!;
    expect(s).not.toHaveProperty('tabs');
    expect(s.fields![0]).not.toHaveProperty('tab');
  });

  it('returns null for an invalid (valid:false) section', () => {
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Children: [] })]]),
      sections: new Map([['stale', {
        sectionId: 'stale', kind: 'subpage', caption: 'Old', formId: 'gone', valid: false,
      }]]),
    });
    expect(buildSection(ctx, 'stale')).toBeNull();
  });

  it('emits actions only on the header section', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Customer',
      Children: [
        { t: 'ac', Caption: 'New', SystemAction: 10, Enabled: true, Visible: true },
        { t: 'ac', Caption: 'Delete', SystemAction: 20, Enabled: true, Visible: true },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map([['header', {
        sectionId: 'header', kind: 'header', caption: 'Customer', formId: 'root', valid: true,
      }]]),
    });
    const section = buildSection(ctx, 'header');
    expect(section!.actions).toHaveLength(2);
    expect(section!.actions![0]!.name).toBe('New');
  });
});

describe('buildSection cues projection', () => {
  it('subpage section with stackgc populates Section.cues', () => {
    const childTree = {
      t: 'lf', ServerId: 'cardPart', PageType: 3, Caption: 'Activities',
      Children: [{
        t: 'stackgc', Caption: 'Ongoing Sales', DesignName: 'OngoingSales',
        Children: [{
          t: 'gc', MappingHint: 'STACKGROUP',
          Children: [
            { t: 'stackc', Caption: 'Sales Quotes', StringValue: '5', HasAction: true, ColumnBinder: { Name: 'a' }, Synopsis: 'Quotes pending' },
            { t: 'stackc', Caption: 'Sales Orders', StringValue: '12', HasAction: true, ColumnBinder: { Name: 'b' } },
          ],
        }],
      }],
    };
    const childForm = makeFormState('cardPart', childTree);
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([
        ['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 2, Children: [] })],
        ['cardPart', childForm],
      ]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'Role Center', formId: 'root', valid: true }],
        ['subpage:Activities', {
          sectionId: 'subpage:Activities', kind: 'subpage',
          caption: 'Activities', formId: 'cardPart', valid: true,
        }],
      ]),
    });
    const section = buildSection(ctx, 'subpage:Activities');
    expect(section).not.toBeNull();
    expect(section!.cues).toBeDefined();
    expect(section!.cues).toHaveLength(2);
    expect(section!.cues![0]).toMatchObject({
      name: 'Sales Quotes', value: '5', groupCaption: 'Ongoing Sales',
      synopsis: 'Quotes pending', hasAction: true,
    });
    expect(section!.cues![1]).toMatchObject({
      name: 'Sales Orders', value: '12', groupCaption: 'Ongoing Sales', hasAction: true,
    });
    expect(section!.cues![1]!.synopsis).toBeUndefined();
  });

  it('a cue group with only an AL control name (Control2) gets no groupCaption', () => {
    const tree = {
      t: 'lf', ServerId: 'root', PageType: 3, Caption: 'Activities',
      Children: [{ t: 'stackgc', Caption: 'Control2', DesignName: 'Control2', Children: [{ t: 'gc', MappingHint: 'STACKGROUP', Children: [
        { t: 'stackc', Caption: 'Open Orders', StringValue: '3', HasAction: true, ColumnBinder: { Name: 'a' } },
      ] }] }],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', tree)]]),
      sections: new Map([['header', { sectionId: 'header', kind: 'header' as const, caption: 'X', formId: 'root', valid: true }]]),
    });
    const cue = buildSection(ctx, 'header')!.cues![0]!;
    expect(cue.name).toBe('Open Orders');
    expect(cue).not.toHaveProperty('groupCaption');
  });

  it('header section without cuegroups omits cues', () => {
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Children: [{ t: 'sc', Caption: 'Name', StringValue: 'X', Visible: true }] })]]),
      sections: new Map([['header', { sectionId: 'header', kind: 'header', caption: 'X', formId: 'root', valid: true }]]),
    });
    const section = buildSection(ctx, 'header');
    expect(section!.cues).toBeUndefined();
  });
});

describe('buildSection — option/enum field surfacing', () => {
  it('exposes options and selectedOption on a sec field in a card section', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Item Card',
      Children: [
        {
          t: 'sec', Caption: 'Type', Visible: true, Editable: true,
          StringValue: 'Service',
          Items: [
            { Text: 'Inventory', Value: '0' },
            { Text: 'Service', Value: '1' },
            { Text: 'Non-Inventory', Value: '2' },
          ],
          CurrentIndex: 1,
          ColumnBinder: { Name: 'type_binder' },
        },
        { t: 'sc', Caption: 'No.', StringValue: '1000', Visible: true, Editable: false },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map([['header', { sectionId: 'header', kind: 'header' as const, caption: 'Item Card', formId: 'root', valid: true }]]),
    });
    const section = buildSection(ctx, 'header');
    expect(section).not.toBeNull();
    const typeField = section!.fields?.find(f => f.name === 'Type');
    expect(typeField).toBeDefined();
    expect(typeField!.options).toEqual([
      { text: 'Inventory', value: '0' },
      { text: 'Service', value: '1' },
      { text: 'Non-Inventory', value: '2' },
    ]);
    expect(typeField!.selectedOption).toEqual({ text: 'Service', value: '1' });
    // Plain text field must not get options
    const noField = section!.fields?.find(f => f.name === 'No.');
    expect(noField!.options).toBeUndefined();
    expect(noField!.selectedOption).toBeUndefined();
  });

  it('falls back to stringValue matching for selectedOption when optionIndex is -1', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Test',
      Children: [
        {
          t: 'sec', Caption: 'Status', Visible: true, Editable: true,
          StringValue: 'Started',
          Items: [
            { Text: 'Not Started', Value: '0' },
            { Text: 'Started', Value: '1' },
          ],
          CurrentIndex: -1,
        },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map([['header', { sectionId: 'header', kind: 'header' as const, caption: 'Test', formId: 'root', valid: true }]]),
    });
    const section = buildSection(ctx, 'header');
    const f = section!.fields?.find(f => f.name === 'Status');
    expect(f!.selectedOption).toEqual({ text: 'Started', value: '1' });
  });

  it('does not set selectedOption when optionIndex is -1 and stringValue matches no option text', () => {
    const root = {
      t: 'lf', ServerId: 'root', PageType: 0, Caption: 'Test',
      Children: [
        {
          t: 'sec', Caption: 'Choice', Visible: true, Editable: true,
          StringValue: '',
          Items: [
            { Text: 'A', Value: '0' },
            { Text: 'B', Value: '1' },
          ],
          CurrentIndex: -1,
        },
      ],
    };
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', root)]]),
      sections: new Map([['header', { sectionId: 'header', kind: 'header' as const, caption: 'Test', formId: 'root', valid: true }]]),
    });
    const section = buildSection(ctx, 'header');
    const f = section!.fields?.find(f => f.name === 'Choice');
    expect(f!.options).toBeDefined();
    expect(f!.selectedOption).toBeUndefined();
  });
});

describe('buildAllSections', () => {
  it('emits sections in canonical order: header, lines, subpages, factboxes', () => {
    const rootForm = makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 5, Children: [] });
    const subForm = makeFormState('sub', { t: 'lf', ServerId: 'sub', PageType: 4, Children: [] });
    const fbForm = makeFormState('fb', { t: 'lf', ServerId: 'fb', PageType: 3, Children: [] });

    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', rootForm], ['sub', subForm], ['fb', fbForm]]),
      sections: new Map<string, SectionDescriptor>([
        // Insertion order intentionally scrambled; output order must be canonical
        ['factbox:Customer FactBox', { sectionId: 'factbox:Customer FactBox', kind: 'factbox', caption: 'FactBox', formId: 'fb', valid: true }],
        ['lines', { sectionId: 'lines', kind: 'lines', caption: 'Lines', formId: 'sub', valid: true }],
        ['header', { sectionId: 'header', kind: 'header', caption: 'Sales Order', formId: 'root', valid: true }],
      ]),
    });

    const sections = buildAllSections(ctx);
    expect(sections.map(s => s.kind)).toEqual(['header', 'lines', 'factbox']);
  });

  it('skips invalid sections', () => {
    const ctx = makeCtx({
      rootFormId: 'root',
      forms: new Map([['root', makeFormState('root', { t: 'lf', ServerId: 'root', PageType: 0, Children: [] })]]),
      sections: new Map<string, SectionDescriptor>([
        ['header', { sectionId: 'header', kind: 'header', caption: 'Customer', formId: 'root', valid: true }],
        ['stale', { sectionId: 'stale', kind: 'subpage', caption: 'Old', formId: 'gone', valid: false }],
      ]),
    });
    const sections = buildAllSections(ctx);
    expect(sections.map(s => s.sectionId)).toEqual(['header']);
  });
});
