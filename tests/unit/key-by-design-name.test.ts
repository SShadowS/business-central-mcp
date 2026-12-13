// #77: keyBy 'designName' names fields and columns by their AL control name (wire DesignName,
// decompiled ElementBuilder: `control.DesignName = definition.Name`), which does not change with
// the user's language. Omitted keyBy is the caption, exactly as before. Protocol layer: name
// resolution, output keys and the section DTO. Services: tests/unit/key-by-design-name-services.test.ts.

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { fields, resolveField, resolveColumn, fieldName, repeaters } from '../../src/protocol/form-views.js';
import { buildSection, buildAllSections, columnCellActions, toSectionField } from '../../src/protocol/section-dto.js';
import { buildBinderToCaptionMap, toRepeaterColumn } from '../../src/protocol/row-mapping.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCEvent } from '../../src/protocol/types.js';

const lf = (children: unknown[], extra: Record<string, unknown> = {}) =>
  buildFormTree({ t: 'lf', ServerId: 'F1', PageType: 0, Children: children, ...extra });

function page42() {
  const rec = JSON.parse(readFileSync('tests/recordings/page42-debug.json', 'utf8'));
  const created = rec.events.find((e: { type: string; controlTree?: { t?: string } }) => e.type === 'FormCreated' && e.controlTree?.t === 'lf');
  return buildFormTree(created.controlTree);
}

describe('resolveField', () => {
  const root = lf([
    { t: 'sc', Caption: 'Y', DesignName: 'X' },          // A: DesignName X, caption Y
    { t: 'sc', Caption: 'X', DesignName: 'Y' },          // B: DesignName Y, caption X
    { t: 'sc', Caption: 'Plain' },                       // no DesignName
    { t: 'sc', Caption: 'Twin', DesignName: 'Dup' },
    { t: 'sc', Caption: 'Other Twin', DesignName: 'dup' },
    { t: 'sc', Caption: 'Pair' },
    { t: 'sc', Caption: 'Pair' },
  ]);

  it('swapped captions and design names: each mode hits its own name space', () => {
    const byDesign = resolveField(root, 'X', 'designName');
    expect(byDesign).toMatchObject({ kind: 'one' });
    expect(byDesign.kind === 'one' && byDesign.node.properties.caption).toBe('Y');
    const byCaption = resolveField(root, 'X');
    expect(byCaption.kind === 'one' && byCaption.node.properties.designName).toBe('Y');
  });

  it('is case-insensitive and accepts an exact controlPath in both modes', () => {
    const path = fields(root)[0]!.controlPath;
    for (const keyBy of [undefined, 'designName'] as const) {
      const m = resolveField(root, path, keyBy);
      expect(m.kind === 'one' && m.node.controlPath).toBe(path);
    }
    expect(resolveField(root, 'x', 'designName').kind).toBe('one');
  });

  it('a duplicate design name is ambiguous (case-insensitively); caption mode keeps first-match', () => {
    const m = resolveField(root, 'DUP', 'designName');
    expect(m.kind).toBe('ambiguous');
    expect(m.kind === 'ambiguous' && m.nodes).toHaveLength(2);
    expect(resolveField(root, 'Twin').kind).toBe('one');
  });

  it('never matches the caption of a control that has a design name; says which names to use', () => {
    const m = resolveField(root, 'Twin', 'designName');
    expect(m).toEqual({ kind: 'none', captionOf: ['Dup'] });
  });

  it('falls back to the caption only for controls without a design name; two of them are ambiguous', () => {
    expect(resolveField(root, 'Plain', 'designName').kind).toBe('one');
    expect(resolveField(root, 'Pair', 'designName').kind).toBe('ambiguous');
    expect(resolveField(root, 'Nope', 'designName')).toEqual({ kind: 'none', captionOf: [] });
  });

  it('does not see repeater cell templates as fields in designName mode', () => {
    const list = lf([{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Qty', DesignName: 'Quantity', ColumnBinder: { Name: 'q' } }],
      CurrentRow: { t: 'rrc', Children: [{ t: 'dc', Caption: 'Qty', DesignName: 'Quantity', ColumnBinder: { Name: 'q' } }] } }]);
    expect(resolveField(list, 'Quantity', 'designName').kind).toBe('none');
  });
});

describe('field names in output', () => {
  const root = page42();
  const rcPaths = [...repeaters(root).keys()];
  const headerFields = () => fields(root).filter(f => !rcPaths.some(p => f.controlPath.startsWith(`${p}/`)));

  it('default output is the caption, unchanged by keyBy caption', () => {
    for (const f of fields(root)) expect(fieldName(f, 'caption')).toBe(fieldName(f));
  });

  it('page 42 header: repeated captions become distinct design names', () => {
    const names = fields(root).map(f => fieldName(f, 'designName'));
    expect(names).toContain('Sell-to Address');
    expect(names).toContain('Bill-to Address');
    expect(names).toContain('Shortcut Dimension 1 Code');
    expect(fields(root).map(f => fieldName(f))).toContain('Afdeling Kode');
  });

  it('every design name read from page 42 resolves back to the same control', () => {
    const seen = new Map<string, number>();
    for (const f of headerFields()) { const n = fieldName(f, 'designName').toLowerCase(); seen.set(n, (seen.get(n) ?? 0) + 1); }
    for (const f of headerFields()) {
      const name = fieldName(f, 'designName');
      if (!name || seen.get(name.toLowerCase())! > 1) continue;
      const m = resolveField(root, name, 'designName');
      expect(m.kind === 'one' && m.node.controlPath, name).toBe(f.controlPath);
    }
  });

  it('toSectionField adds caption only when it differs from the name', () => {
    const r = lf([{ t: 'sc', Caption: 'Address', DesignName: 'Sell-to Address' }, { t: 'sc', Caption: 'City', DesignName: 'City' }, { t: 'sc', Caption: 'Plain' }]);
    const [a, c, p] = fields(r);
    expect(toSectionField(a!)).toMatchObject({ name: 'Address' });
    expect(toSectionField(a!, 'designName')).toMatchObject({ name: 'Sell-to Address', caption: 'Address' });
    expect(toSectionField(c!, 'designName').caption).toBeUndefined();
    expect(toSectionField(p!, 'designName')).toMatchObject({ name: 'Plain' });
    expect(toSectionField(p!, 'designName').caption).toBeUndefined();
  });
});

describe('columns', () => {
  const list = lf([{ t: 'rc', Columns: [
    { t: 'rcc', Caption: 'Afdeling Kode', DesignName: 'Shortcut Dimension 1 Code', ColumnBinder: { Name: 'c1', Path: '18_Customer.1' } },
    { t: 'rcc', Caption: 'Name', DesignName: 'Name', ColumnBinder: { Name: 'c2' } },
    { t: 'rcc', Caption: 'Name', ColumnBinder: { Name: 'c3' } },                         // no design name, caption = another's design name
    { t: 'rcc', Caption: 'Name #2', ColumnBinder: { Name: 'c4' } },
    { t: 'rcc', DesignName: 'NoCaption', ColumnBinder: { Name: 'c5' } },
    { t: 'rcc', ColumnBinder: { Name: 'c6' } },
  ] }]);
  const rc = [...repeaters(list).values()][0]!;
  const cols = rc.columns.map(toRepeaterColumn);

  it('caption keys are unchanged, with the #n suffix on repeats', () => {
    expect([...buildBinderToCaptionMap(cols).values()]).toEqual(['Afdeling Kode', 'Name', 'Name#2', 'Name #2', 'c5', 'c6']);
    expect(buildBinderToCaptionMap(cols, 'caption')).toEqual(buildBinderToCaptionMap(cols));
  });

  it('design-name keys: design-name-backed columns claim their key first, in column order', () => {
    const map = buildBinderToCaptionMap(cols, 'designName');
    expect([...map.keys()]).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    expect([...map.values()]).toEqual(['Shortcut Dimension 1 Code', 'Name', 'Name#2', 'Name #2', 'NoCaption', 'c6']);
  });

  it('a design-name-less caption equal to another design name gets the suffix; the plain name resolves to the backed one', () => {
    const map = buildBinderToCaptionMap(cols, 'designName');
    expect(map.get('c2')).toBe('Name');
    expect(map.get('c3')).toBe('Name#2');
    const m = resolveColumn(rc.columns, 'Name', 'designName');
    expect(m.kind === 'one' && m.node.columnBinder?.name).toBe('c2');
    // a suffixed output key is not an input name
    expect(resolveColumn(rc.columns, 'Name#2', 'designName').kind).toBe('none');
  });

  it('resolveColumn: caption mode is today\'s caption find; design name mode refuses duplicates and captions of named columns', () => {
    expect(resolveColumn(rc.columns, 'afdeling kode').kind).toBe('one');
    expect(resolveColumn(rc.columns, 'Afdeling Kode', 'designName')).toEqual({ kind: 'none', captionOf: ['Shortcut Dimension 1 Code'] });
    expect(resolveColumn(rc.columns, 'shortcut dimension 1 code', 'designName').kind).toBe('one');
    const dup = lf([{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'A', DesignName: 'D', ColumnBinder: { Name: 'a' } }, { t: 'rcc', Caption: 'B', DesignName: 'D', ColumnBinder: { Name: 'b' } }] }]);
    expect(resolveColumn([...repeaters(dup).values()][0]!.columns, 'D', 'designName').kind).toBe('ambiguous');
  });

  it('cellActions.column equals the cell key in each mode', () => {
    const acts = lf([{ t: 'rc', Columns: [
      { t: 'rcc', Caption: 'Balance (LCY)', DesignName: 'Balance', ColumnBinder: { Name: 'b' }, SystemActionCount: 1 },
      { t: 'rcc', DesignName: 'Hidden Caption', ColumnBinder: { Name: 'h' }, SystemActionCount: 1 },
    ], CurrentRow: { t: 'rrc', Children: [
      { t: 'dc', Caption: 'Balance (LCY)', DesignName: 'Balance', ColumnBinder: { Name: 'b' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
      { t: 'dc', DesignName: 'Hidden Caption', ColumnBinder: { Name: 'h' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
    ] } }]);
    const r = [...repeaters(acts).values()][0]!;
    expect(columnCellActions(r).map(c => c.column)).toEqual(['Balance (LCY)']);
    expect(columnCellActions(r, 'designName').map(c => c.column)).toEqual(['Balance', 'Hidden Caption']);
  });
});

describe('buildSection / buildAllSections', () => {
  function open(controlTree: Record<string, unknown>, rows?: Array<{ bookmark: string; cells: Record<string, unknown> }>, repeaterPath = 'server:c[0]') {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1');
    repo.applyToPage('pc:1', [{ type: 'FormCreated', formId: 'F1', isReload: false, controlTree } as BCEvent]);
    if (rows) repo.seedRepeaterRows('pc:1', 'F1', repeaterPath, rows);
    return repo.get('pc:1')!;
  }

  it('default output is deep-equal with keyBy omitted and keyBy caption', () => {
    const ctx = open({ t: 'lf', ServerId: 'F1', PageType: 0, Children: [{ t: 'sc', Caption: 'Address', DesignName: 'Sell-to Address', StringValue: 'a' }] });
    expect(buildAllSections(ctx, 'caption')).toEqual(buildAllSections(ctx));
    expect(buildSection(ctx, 'header', 'caption')).toEqual(buildSection(ctx, 'header'));
    expect(buildSection(ctx, 'header')!.fields).toEqual([expect.objectContaining({ name: 'Address' })]);
    expect(JSON.stringify(buildSection(ctx, 'header'))).not.toContain('"caption":"Address"');
  });

  it('designName: field names, caption, tabs stay, and row cell keys', () => {
    const ctx = open({
      t: 'lf', ServerId: 'F1', PageType: 1, Children: [{ t: 'rc', Columns: [
        { t: 'rcc', Caption: 'Afdeling Kode', DesignName: 'Shortcut Dimension 1 Code', ColumnBinder: { Name: 'c1' } },
        { t: 'rcc', Caption: 'Name', ColumnBinder: { Name: 'c2' } },
      ] }],
    }, [{ bookmark: 'B1', cells: { c1: { stringValue: 'SALG' }, c2: { stringValue: 'Adatum' } } }]);
    expect(buildSection(ctx, 'header')!.rows).toEqual([{ bookmark: 'B1', cells: { 'Afdeling Kode': 'SALG', Name: 'Adatum' } }]);
    expect(buildSection(ctx, 'header', 'designName')!.rows).toEqual([{ bookmark: 'B1', cells: { 'Shortcut Dimension 1 Code': 'SALG', Name: 'Adatum' } }]);
  });

  it('page 42: design-name field names are unique within the header', () => {
    const root = page42();
    const rcPaths = [...repeaters(root).keys()];
    const names = fields(root).filter(f => !rcPaths.some(p => f.controlPath.startsWith(`${p}/`))).map(f => fieldName(f, 'designName')).filter(Boolean);
    const dups = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dups).toEqual([]);
  });
});
