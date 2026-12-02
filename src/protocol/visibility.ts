// src/protocol/visibility.ts
//
// Effective-visibility derivation. A control is effectively visible when every
// ancestor group it lives inside is visible AND its own `visible` is true.
// This mirrors how BC's web client renders: a hidden gc collapses its entire
// subtree regardless of the descendants' own Visible flags.
//
// Group visibility comes from:
//   1. The static current value at parse time (LogicalControlSerializer.cs:81)
//   2. Mutations broadcast by the server via `PropertyChanged` events on the
//      gc's controlPath (FormProjection.apply handles those updates)
//
// Wizard steps need nothing else: when Next/Back changes the step, BC sends
// PropertyChanged Visible on the step groups AND their descendants (the
// published Visible is the effective one), and sends nothing when Next fails.
// Live cronus29 (fixture page 50993, variable-bound step groups) and cronus283
// (page 1803). An earlier client-side step counter assumed BC sent nothing; it
// advanced on a refused Next and never followed an AL that skips a step.

import type { GroupVisibility } from './types.js';
import type { FormNode } from './form-node.js';
import { findByControlPath, ancestorGroupPaths } from './form-tree-walk.js';

export function isEffectivelyVisible(
  root: FormNode,
  controlPath: string,
  groupVisibility: GroupVisibility,
): boolean {
  const node = findByControlPath(root, controlPath);
  const intrinsic = node ? (node.properties.visible ?? true) : true;
  for (const p of ancestorGroupPaths(root, controlPath)) {
    // Untracked paths default to visible — only paths the parser saw as gc are
    // recorded; unknown ancestors must not fail-closed and hide everything.
    if (groupVisibility.has(p) && !groupVisibility.get(p)) return false;
  }
  return intrinsic;
}
