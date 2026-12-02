import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import type { BCEvent } from '../../src/protocol/types.js';
import {
  fields as treeFields, groupVisibility as treeGroupVisibility,
} from '../../src/protocol/form-views.js';
import { ancestorGroupPaths } from '../../src/protocol/form-tree-walk.js';
import { isGroupNode, isLogicalFormNode } from '../../src/protocol/form-node.js';

function loadWizardTree(): unknown {
  return JSON.parse(readFileSync('tests/recordings/cdo-wizard-page6175295-tree.json', 'utf8'));
}

describe('buildFormTree — dynamic step detection', () => {
  const tree = buildFormTree(loadWizardTree());

  it('records groupVisibility for every gc encountered', () => {
    // The Continia wizard has 11 top-level gcs (toolbar, banners, steps, action bar)
    const gv = treeGroupVisibility(tree);
    expect(gv.size).toBeGreaterThanOrEqual(7);
  });

  it('flags top-level gcs with ExpressionProperties.Visible as dynamic steps (hasVisibleExpression)', () => {
    if (!isLogicalFormNode(tree)) throw new Error('expected lf');
    const dynamicSteps = tree.children.filter(
      n => isGroupNode(n) && n.properties.hasVisibleExpression && /^Step/i.test(n.properties.designName ?? ''),
    );
    expect(dynamicSteps.length).toBeGreaterThanOrEqual(7);
    // Welcome step is initially visible; Step0..StepFinish hidden
    const initiallyVisible = dynamicSteps.filter(n => (n.properties.visible ?? true) === true);
    expect(initiallyVisible.length).toBe(1);
  });

  it('attaches ancestorGroupPaths to fields nested in step gcs', () => {
    const fieldInsideStep = treeFields(tree).find(f =>
      ancestorGroupPaths(tree, f.controlPath).some(p => p.startsWith('server:c[')),
    );
    expect(fieldInsideStep).toBeDefined();
    expect(ancestorGroupPaths(tree, fieldInsideStep!.controlPath).length).toBeGreaterThan(0);
  });

  it('does not flag toolbar/actionbar gcs as dynamic steps', () => {
    // Top-level children include MappingHint=TOOLBAR (idx 0) and ACTIONBAR (idx 10).
    // Neither has ExpressionProperties.Visible → must NOT appear in dynamicSteps.
    if (!isLogicalFormNode(tree)) throw new Error('expected lf');
    const stepPaths = tree.children
      .filter(n => isGroupNode(n) && n.properties.hasVisibleExpression && /^Step/i.test(n.properties.designName ?? ''))
      .map(n => n.controlPath);
    expect(stepPaths).not.toContain('server:c[0]');  // TOOLBAR
    expect(stepPaths).not.toContain('server:c[10]'); // ACTIONBAR
  });
});

describe('FormProjection — gc PropertyChanged routing', () => {
  it('updates groupVisibility when PropertyChanged targets a tracked gc', async () => {
    // Build a form with a real gc in the tree so that treeGroupVisibility can
    // track it. The gc is the first child → server:c[0].
    const { FormProjection } = await import('../../src/protocol/form-state.js');
    const { buildFormTree } = await import('../../src/protocol/form-tree-builder.js');
    const { groupVisibility } = await import('../../src/protocol/form-views.js');
    const p = new FormProjection();
    const root = buildFormTree({
      t: 'lf', ServerId: 'F1', PageType: 0,
      Children: [{ t: 'gc', Caption: 'General', Visible: true, Children: [] }],
    });
    const base = p.createInitial('F1');
    const form = { ...base, root };

    const updated = p.apply(form, {
      type: 'PropertyChanged',
      formId: 'F1',
      controlPath: 'server:c[0]',  // gc is at index 0
      changes: { Visible: false },
    } as BCEvent);

    expect(groupVisibility(updated.root).get('server:c[0]')).toBe(false);
  });

  it('leaves groupVisibility untouched when controlPath is not tracked', async () => {
    // A gc at server:c[0] is tracked. An event targeting server:c[42] (not in
    // the tree) is silently dropped — the gc at c[0] retains its initial value.
    const { FormProjection } = await import('../../src/protocol/form-state.js');
    const { buildFormTree } = await import('../../src/protocol/form-tree-builder.js');
    const { groupVisibility } = await import('../../src/protocol/form-views.js');
    const p = new FormProjection();
    const root = buildFormTree({
      t: 'lf', ServerId: 'F1', PageType: 0,
      Children: [{ t: 'gc', Caption: 'General', Visible: true, Children: [] }],
    });
    const base = p.createInitial('F1');
    const form = { ...base, root };

    const updated = p.apply(form, {
      type: 'PropertyChanged',
      formId: 'F1',
      controlPath: 'server:c[42]',  // not in tree
      changes: { Visible: false },
    } as BCEvent);

    // gc at c[0] retains its initial visible:true value
    expect(groupVisibility(updated.root).get('server:c[0]')).toBe(true);
    // the unknown path is not added to groupVisibility
    expect(groupVisibility(updated.root).has('server:c[42]')).toBe(false);
  });
});
