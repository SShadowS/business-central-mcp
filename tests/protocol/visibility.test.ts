import { describe, it, expect } from 'vitest';
import { isEffectivelyVisible } from '../../src/protocol/visibility.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';

// Helper: build a minimal form tree with a gc at c[3] containing a sc at c[3]/c[0],
// and an outer gc at c[0] wrapping an inner gc at c[0]/c[1].
function buildSimpleTree() {
  return buildFormTree({
    t: 'lf', ServerId: 'F1', PageType: 0,
    Children: [
      // c[0]: outer gc (used for outer-hidden test)
      { t: 'gc', Caption: 'Outer', Visible: false, Children: [
        // c[0]/c[0]: inner gc (visible)
        { t: 'gc', Caption: 'Inner', Visible: true, Children: [
          // c[0]/c[0]/c[0]: field inside both
          { t: 'sc', Caption: 'InnerField', Visible: true, ColumnBinder: { Name: 'b1' } },
        ] },
      ] },
      // c[1]: gc with both ancestors visible
      { t: 'gc', Caption: 'Parent', Visible: true, Children: [
        // c[1]/c[0]: inner gc visible
        { t: 'gc', Caption: 'Child', Visible: true, Children: [
          // c[1]/c[0]/c[0]: field
          { t: 'sc', Caption: 'VisibleField', Visible: true, ColumnBinder: { Name: 'b2' } },
        ] },
      ] },
      // c[2]: gc with parent hidden
      { t: 'gc', Caption: 'HiddenParent', Visible: false, Children: [
        // c[2]/c[0]: inner gc visible
        { t: 'gc', Caption: 'HiddenChild', Visible: true, Children: [
          // c[2]/c[0]/c[0]: field
          { t: 'sc', Caption: 'HiddenByAncestor', Visible: true, ColumnBinder: { Name: 'b3' } },
        ] },
      ] },
      // c[3]: gc visible, contains field with own Visible:false
      { t: 'gc', Caption: 'General', Visible: true, Children: [
        // c[3]/c[0]: field with own hidden flag
        { t: 'sc', Caption: 'SelfHiddenField', Visible: false, ColumnBinder: { Name: 'b4' } },
        // c[3]/c[1]: field visible, no ancestor hidden
        { t: 'sc', Caption: 'NormalField', Visible: true, ColumnBinder: { Name: 'b5' } },
      ] },
      // c[4]: field directly off root (no gc ancestor)
      { t: 'sc', Caption: 'RootField', Visible: true, ColumnBinder: { Name: 'b6' } },
      // c[5]: field directly off root, self-hidden
      { t: 'sc', Caption: 'RootHiddenField', Visible: false, ColumnBinder: { Name: 'b7' } },
    ],
  });
}

describe('isEffectivelyVisible', () => {
  it('returns false when the control itself is hidden', () => {
    const root = buildSimpleTree();
    const groupVis = new Map<string, boolean>([
      ['server:c[3]', true],
    ]);
    // c[3]/c[0] has Visible:false
    expect(isEffectivelyVisible(root, 'server:c[3]/c[0]', groupVis)).toBe(false);
  });

  it('returns true when control is visible and has no gc ancestors', () => {
    const root = buildSimpleTree();
    // c[4] is directly off root, Visible:true
    expect(isEffectivelyVisible(root, 'server:c[4]', new Map())).toBe(true);
  });

  it('returns true when every ancestor gc in the map is visible', () => {
    const root = buildSimpleTree();
    const groupVis = new Map<string, boolean>([
      ['server:c[1]', true],
      ['server:c[1]/c[0]', true],
    ]);
    // c[1]/c[0]/c[0] — all ancestors visible
    expect(isEffectivelyVisible(root, 'server:c[1]/c[0]/c[0]', groupVis)).toBe(true);
  });

  it('returns false when ANY ancestor is recorded as hidden', () => {
    const root = buildSimpleTree();
    const groupVis = new Map<string, boolean>([
      ['server:c[2]', false],
      ['server:c[2]/c[0]', true],
    ]);
    // c[2]/c[0]/c[0] — outer ancestor hidden
    expect(isEffectivelyVisible(root, 'server:c[2]/c[0]/c[0]', groupVis)).toBe(false);
  });

  it('treats untracked ancestor paths as visible (default-true)', () => {
    const root = buildSimpleTree();
    // c[3]/c[1] has a gc ancestor c[3] not in the empty map — should default visible
    expect(isEffectivelyVisible(root, 'server:c[3]/c[1]', new Map())).toBe(true);
  });

});
