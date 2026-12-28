// src/protocol/form-state.ts
import type {
  RepeaterRow, ControlContainerType,
  BCEvent, DataLoadedEvent, RowDeltaEvent, PropertyChangedEvent, BookmarkChangedEvent,
  ControlInsertedEvent, ControlRemovedEvent,
} from './types.js';
import { childrenOf, type FormNode } from './form-node.js';
import type { NodeProperties } from './form-node.js';
import { readFieldActions, mergeFieldActions } from './form-node.js';
import { buildFormTree, buildNotification, buildControl } from './form-tree-builder.js';
import { applyPropertyChange, buildPathIndex, changeFilterChild } from './form-tree-mutator.js';
import { repeaters as treeRepeaters, addIns as treeAddIns } from './form-views.js';

export interface FormState {
  readonly formId: string;
  readonly parentFormId?: string;
  /** Reactive control tree — replaced (with structural sharing) by FormProjection.apply via the tree mutator.
   * Source of truth for fields/actions/tabs/repeaters/groupVisibility (computed via form-views.ts). */
  readonly root: FormNode;
  /** Repeater rows keyed by repeater controlPath. */
  readonly rows: ReadonlyMap<string, readonly RepeaterRow[]>;
  readonly containerType?: ControlContainerType;
  /**
   * What AL sent each control add-in (`MethodInvoked`), keyed by add-in controlPath, oldest first,
   * the last `MAX_ADDIN_CALLS`. Never cleared on `ControlAddInRefresh`: BC re-sends that on every
   * form refresh, and the AL that filled the add-in usually does not run again.
   */
  readonly addInCalls?: ReadonlyMap<string, readonly AddInCall[]>;
}

export interface AddInCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

export const MAX_ADDIN_CALLS = 20;

export class FormProjection {
  /** Creates an empty FormState for the given formId. */
  createInitial(formId: string, parentFormId?: string): FormState {
    const root = buildFormTree({ t: 'lf', ServerId: formId, Children: [], PageType: -1 });
    return {
      formId,
      parentFormId,
      root,
      rows: new Map(),
    };
  }

  /** Applies a single BCEvent to the given FormState, returning an updated copy. */
  apply(form: FormState, event: BCEvent): FormState {
    switch (event.type) {
      case 'DataLoaded':
        return this.applyDataLoaded(form, event);
      case 'RowDelta':
        return this.applyRowDelta(form, event);
      case 'PropertyChanged':
        return this.applyPropertyChanged(form, event);
      case 'BookmarkChanged':
        return this.applyBookmarkChanged(form, event);
      case 'AddInCalled': {
        // No-op unless the add-in is this form's, so the repo can try the part that owns it.
        if (!treeAddIns(form.root).some(a => a.controlPath === event.controlPath)) return form;
        const calls = [...(form.addInCalls?.get(event.controlPath) ?? []), { method: event.method, args: event.args }];
        const addInCalls = new Map(form.addInCalls);
        addInCalls.set(event.controlPath, calls.slice(-MAX_ADDIN_CALLS));
        return { ...form, addInCalls };
      }
      case 'ControlInserted':
      case 'ControlRemoved':
        return event.notification ? this.applyNotification(form, event) : this.applyFilterChild(form, event);
      default:
        return form;
    }
  }

  /** A filter line, or a line's value control, BC added or removed (see `changeFilterChild`). */
  private applyFilterChild(form: FormState, event: ControlInsertedEvent | ControlRemovedEvent): FormState {
    const root = changeFilterChild(form.root, event.controlPath, event.index,
      event.type === 'ControlInserted' ? path => buildControl(event.control, path) : undefined);
    return root === form.root ? form : { ...form, root };
  }

  /** Keep the form's notifications in BC's order: their position is their path (`n[index]`). */
  private applyNotification(form: FormState, event: ControlInsertedEvent | ControlRemovedEvent): FormState {
    const all = childrenOf(form.root);
    const shown = all.filter(c => c.type === 'nlc');
    if (event.type === 'ControlInserted') shown.splice(event.index, 0, buildNotification(event.control, event.index));
    else shown.splice(event.index, 1);
    const move = (n: FormNode, i: number): FormNode => {
      const path = `server:n[${i}]`;
      const from = n.controlPath;
      if (from === path) return n;
      return { ...n, controlPath: path, children: childrenOf(n).map(c => ({ ...c, controlPath: path + c.controlPath.slice(from.length) })) } as FormNode;
    };
    return { ...form, root: { ...form.root, children: [...all.filter(c => c.type !== 'nlc'), ...shown.map(move)] } as FormNode };
  }

  private applyDataLoaded(form: FormState, event: DataLoadedEvent): FormState {
    // Look up the RepeaterNode in the tree; if absent, this is a no-op.
    const repeaterNode = treeRepeaters(form.root).get(event.controlPath);
    if (!repeaterNode) return form;

    const extractedRows = extractRows(event.rows);

    let newRows: readonly RepeaterRow[];
    if (event.currentRowOnly) {
      // Upsert by bookmark: update matched rows in place and append any row whose
      // bookmark is new (BC can re-bookmark the current row, e.g. draft→committed,
      // which the old update-only map would silently drop).
      const existing = form.rows.get(event.controlPath) ?? [];
      const seen = new Set<string>();
      newRows = [
        ...existing.map(r => {
          const upd = extractedRows.find(x => x.bookmark === r.bookmark);
          if (upd) seen.add(upd.bookmark);
          return upd ?? r;
        }),
        ...extractedRows.filter(x => !seen.has(x.bookmark) && !existing.some(r => r.bookmark === x.bookmark)),
      ];
    } else {
      newRows = extractedRows;
    }

    const newRowsMap = new Map(form.rows);
    newRowsMap.set(event.controlPath, newRows);
    return { ...form, rows: newRowsMap };
  }

  /**
   * Apply an incremental repeater-row delta (insert / update / remove) delivered
   * as a top-level DataRow* change. No-op if the repeater path is not in this
   * form's tree (so the facade falls back to the child form that owns it).
   */
  private applyRowDelta(form: FormState, event: RowDeltaEvent): FormState {
    const repeaterNode = treeRepeaters(form.root).get(event.controlPath);
    if (!repeaterNode) return form;

    const existing = form.rows.get(event.controlPath) ?? [];
    let next: readonly RepeaterRow[];

    if (event.op === 'remove') {
      if (!existing.some(r => r.bookmark === event.bookmark)) return form;
      next = existing.filter(r => r.bookmark !== event.bookmark);
    } else {
      const row: RepeaterRow = { bookmark: event.bookmark, cells: rowCells(event.cells) };
      const idx = existing.findIndex(r => r.bookmark === event.bookmark);
      if (idx >= 0) {
        const copy = existing.slice();
        copy[idx] = row;
        next = copy;
      } else {
        const at = event.op === 'insert' && typeof event.index === 'number'
          ? Math.max(0, Math.min(event.index, existing.length))
          : existing.length;
        const copy = existing.slice();
        copy.splice(at, 0, row);
        next = copy;
      }
    }

    const newRowsMap = new Map(form.rows);
    newRowsMap.set(event.controlPath, next);
    return { ...form, rows: newRowsMap };
  }

  private applyPropertyChanged(form: FormState, event: PropertyChangedEvent): FormState {
    const changes = event.changes as Record<string, unknown>;

    // A part's own form-level change: never the host's state, and of the part's only its record.
    if (isHostedPartChange(event)) {
      if (event.refFormId !== form.formId || typeof changes.Bookmark !== 'string') return form;
      const root = applyPropertyChange(form.root, 'server:', { bookmark: changes.Bookmark });
      return root === form.root ? form : { ...form, root };
    }

    // The current-row control `{repeater}/cr` has no node of its own. BC names the current row
    // in the top-level `Bookmark` of each of its changes (RepeaterRowControlObserver
    // IncludeRowBookmark). Live Cronus28 (Sales Invoice 43 lines, SetCurrentRow to a
    // DraftRecord): `Data.CurrentBookmark` did not move, but a `cr` change in the same response
    // carried the draft row; `Changes.Bookmark` on `cr` never came, so it is not read. Events
    // apply in order, so the latest of this and `Data.CurrentBookmark` wins.
    const currentRow = /^(.*)\/cr$/.exec(event.controlPath);
    if (currentRow) {
      const repeaterPath = currentRow[1]!;
      const bookmark = event.rowBookmark;
      const repeater = treeRepeaters(form.root).get(repeaterPath);
      if (!bookmark || !repeater || repeater.properties.bookmark === bookmark) return form;
      const root = applyPropertyChange(form.root, repeaterPath, { bookmark });
      return root === form.root ? form : { ...form, root };
    }

    // Translate BC's wire property names (PascalCase) → NodeProperties (camelCase)
    const nodeChanges: NodeProperties = {};
    if ('Visible' in changes && typeof changes.Visible === 'boolean') (nodeChanges as Record<string, unknown>).visible = changes.Visible;
    if ('Editable' in changes && typeof changes.Editable === 'boolean') (nodeChanges as Record<string, unknown>).editable = changes.Editable;
    if ('Enabled' in changes && typeof changes.Enabled === 'boolean') (nodeChanges as Record<string, unknown>).enabled = changes.Enabled;
    if ('Caption' in changes && typeof changes.Caption === 'string') (nodeChanges as Record<string, unknown>).caption = changes.Caption;
    if ('StyleView' in changes) (nodeChanges as Record<string, unknown>).styleView = typeof changes.StyleView === 'number' ? changes.StyleView : undefined;
    if ('StringValue' in changes) (nodeChanges as Record<string, unknown>).stringValue = changes.StringValue == null ? undefined : String(changes.StringValue);
    if ('ObjectValue' in changes) (nodeChanges as Record<string, unknown>).objectValue = changes.ObjectValue;
    if ('HideValue' in changes && typeof changes.HideValue === 'boolean') (nodeChanges as Record<string, unknown>).hideValue = changes.HideValue;
    if ('Bookmark' in changes && typeof changes.Bookmark === 'string') (nodeChanges as Record<string, unknown>).bookmark = changes.Bookmark;
    // A repeater's current row: `Data.CurrentBookmark` (LogicalControlDataObserver, and
    // LogicalControlSerializer writes it in the repeater's `Data` at build; captured on pages 22
    // and 42). Null means BC has no current row: clear it.
    if ('Data.CurrentBookmark' in changes) {
      const cur = changes['Data.CurrentBookmark'];
      (nodeChanges as Record<string, unknown>).bookmark = typeof cur === 'string' && cur ? cur : undefined;
    }
    if ('HasFiltersApplied' in changes && typeof changes.HasFiltersApplied === 'boolean') (nodeChanges as Record<string, unknown>).hasFiltersApplied = changes.HasFiltersApplied;

    // Option fields: BC echoes the selected index as CurrentIndex. When a
    // SaveValue echoes only StringValue (no CurrentIndex), the build-time
    // optionIndex is now stale — clear it so section-dto falls back to matching
    // the new stringValue against the option texts instead of reporting the
    // pre-change option.
    if ('CurrentIndex' in changes && typeof changes.CurrentIndex === 'number') {
      (nodeChanges as Record<string, unknown>).optionIndex = changes.CurrentIndex;
    } else if ('StringValue' in changes) {
      (nodeChanges as Record<string, unknown>).optionIndex = undefined;
    }

    // Field actions (AssistEditAction / DrillDownAction / LookupAction): BC re-publishes an
    // action object when its Enabled changes (EditLogicalControlObserver). A current-row
    // cell (`{repeater}/cr/c[N]`, `cr/c[N]/c[M]` in a tree column) has no node of its own: its
    // actions are its column's (`co[N]`, `co[N]/c[M]`, built from the same cell template). Only the actions go there: the cell's
    // value and Editable belong to the one current row, not to the column.
    const { actions: actionChange, mentioned } = readFieldActions(changes);
    let root = form.root;
    if (mentioned) {
      const cell = /^(.*)\/cr\/c(\[\d+\](?:\/c\[\d+\])?)$/.exec(event.controlPath);
      const target = cell ? `${cell[1]}/co${cell[2]}` : event.controlPath;
      const node = buildPathIndex(root).get(target);
      if (node) {
        const merged = mergeFieldActions(node.properties.fieldActions, actionChange);
        root = applyPropertyChange(root, target, { fieldActions: merged });
      }
    }

    // Nothing this reducer tracks changed (e.g. an event carrying only
    // ValidationResults / ShowMandatory / Items). Return the same reference so
    // the "no change → same root" contract holds and the WeakMap view caches
    // are not needlessly invalidated.
    if (Object.keys(nodeChanges).length > 0) root = applyPropertyChange(root, event.controlPath, nodeChanges);
    if (root === form.root) return form;
    return { ...form, root };
  }

  /**
   * A row re-key (PreviousValue -> Value): rename the loaded row, keeping its cells, so a
   * later SetCurrentRow names a bookmark BC still has loaded (an old key would raise
   * InvalidBookmarkException and end the session, #48) and the change set's following
   * DataRowUpdated (new key) updates the row instead of appending a duplicate. The
   * repeater's current-row bookmark follows when it named the old key. No-op when the
   * repeater is not in this form's tree (the facade then tries the child form).
   */
  private applyBookmarkChanged(form: FormState, event: BookmarkChangedEvent): FormState {
    const repeaterNode = treeRepeaters(form.root).get(event.controlPath);
    if (!repeaterNode) return form;
    let next = form;
    const existing = form.rows.get(event.controlPath);
    const idx = existing ? existing.findIndex(r => r.bookmark === event.previousBookmark) : -1;
    if (existing && idx >= 0) {
      const copy = existing.filter((r, i) => i === idx || r.bookmark !== event.bookmark);
      const at = copy.findIndex(r => r.bookmark === event.previousBookmark);
      copy[at] = { ...copy[at]!, bookmark: event.bookmark };
      const rows = new Map(form.rows);
      rows.set(event.controlPath, copy);
      next = { ...next, rows };
    }
    if (repeaterNode.properties.bookmark === event.previousBookmark) {
      const root = applyPropertyChange(next.root, event.controlPath, { bookmark: event.bookmark });
      if (root !== next.root) next = { ...next, root };
    }
    return next;
  }
}

/**
 * A row's cells keyed by column binder name. The column a list page names in
 * IndentationControls rides inside a `treenode` cell (`TreeNodeControlSerializer`,
 * `{ type: 'treeNode', children: { <binder>: <cell> } }`; live cronus29 Chart of Accounts 16
 * "Name"), so its cell is lifted out to its own key.
 */
export function rowCells(raw: unknown): Record<string, unknown> {
  const cells: Record<string, unknown> = {};
  for (const [key, cell] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const tree = cell as { type?: unknown; children?: unknown } | null;
    if (tree && typeof tree === 'object' && tree.type === 'treeNode' && tree.children && typeof tree.children === 'object') {
      Object.assign(cells, rowCells(tree.children));
    } else {
      cells[key] = cell;
    }
  }
  return cells;
}

/** The rows of a DataLoaded event's `rows` (DataRowInserted / DataRowUpdated changes). */
export function extractRows(rawRows: unknown[]): RepeaterRow[] {
  const rows: RepeaterRow[] = [];
  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    // BC28's /csh wire uses the long-name keys; accept the abbreviated tags
    // (drich/druch) too in case an older tier emits them. The [1] payload is
    // guarded so a malformed row (e.g. [index, null]) can't throw and abort
    // the whole batch.
    const rowData = (r['DataRowInserted'] ?? r['DataRowUpdated'] ?? r['drich'] ?? r['druch']) as unknown[] | undefined;
    if (Array.isArray(rowData) && rowData.length >= 2 && rowData[1] && typeof rowData[1] === 'object') {
      const payload = rowData[1] as Record<string, unknown>;
      rows.push({
        bookmark: (payload['bookmark'] ?? payload['Bookmark'] ?? '') as string,
        cells: rowCells(payload['cells'] ?? payload['Cells']),
      });
    }
  }
  return rows;
}

/**
 * A `server:` PropertyChanged that belongs to a hosted part (factbox, subpage),
 * not to the form it is reported on. BC sends one change set per observed root
 * form (`formId`), and a part LogicalForm's own properties (Bookmark, State,
 * ServerFormHandle, ...) arrive in its host's set on `server:`; only
 * `ControlReference.formId` (`refFormId`) names the part. Verified live
 * (cronus29, Customer Card 21): every factbox's form-level change carried the
 * host's formId with the factbox's own refFormId.
 */
export function isHostedPartChange(event: PropertyChangedEvent): boolean {
  return event.controlPath === 'server:' && event.refFormId !== undefined && event.refFormId !== event.formId;
}

/**
 * Table id of a BC record bookmark, or undefined when it is not one (e.g. a
 * draft-row GUID). Wire format `<len hex>_<base64url>` or `<len>;<base64>`
 * with trailing zero bytes trimmed (decompiled NavBookmarkHelper.Parse); the
 * first 4 bytes are the table id, little-endian (RecordBookmark.TableId).
 */
export function bookmarkTableId(bookmark: string): number | undefined {
  const m = /^[0-9A-Fa-f]+[_;](.+)$/.exec(bookmark);
  if (!m) return undefined;
  const bytes = Buffer.alloc(4);
  Buffer.from(m[1]!, 'base64').copy(bytes, 0, 0, 4);
  return bytes.readInt32LE(0);
}
