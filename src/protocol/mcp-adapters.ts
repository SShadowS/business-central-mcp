// src/protocol/mcp-adapters.ts
//
// Adapters from internal FormNode tree shapes to MCP output DTOs
// (ControlField, ActionInfo). Used at the MCP boundary only -- internal
// code reads FieldNode/ActionNode directly via form-views.ts.

import { fieldActionFlags, type FieldNode, type FormNode } from './form-node.js';
import { ancestorGroupPaths } from './form-tree-walk.js';
import type { ControlField } from './types.js';
import { fieldName, type KeyBy } from './form-views.js';

export function fieldNodeToControlField(root: FormNode, f: FieldNode, keyBy?: KeyBy): ControlField {
  return {
    controlPath: f.controlPath,
    caption: fieldName(f, keyBy),
    type: f.type,
    editable: f.properties.editable !== false,
    visible: f.properties.visible ?? true,
    stringValue: f.properties.stringValue,
    value: f.properties.objectValue ?? f.properties.stringValue,
    columnBinderName: f.columnBinder?.name,
    ...fieldActionFlags(f.properties, f.canShowSimpleLookup),
    ...(f.properties.showMandatory ? { showMandatory: true } : {}),
    ancestorGroupPaths: ancestorGroupPaths(root, f.controlPath),
  };
}
