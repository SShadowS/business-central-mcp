import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, ProtocolError, PageContextNotFoundError, SectionNotFoundError, type BCError } from '../core/errors.js';
import { raisedError } from '../protocol/error-classifier.js';
import { allMessages, awaitsAnswer } from '../protocol/mutation-result.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type { BCEvent, ControlInsertedEvent, FilterInteraction } from '../protocol/types.js';
import { FilterOperation } from '../protocol/types.js';
import { resolveSection } from '../protocol/section-resolver.js';
import { filterControlPath, pickColumn, controlName, type KeyBy } from '../protocol/form-views.js';
import type { RepeaterColumnNode } from '../protocol/form-node.js';
import { extractValidationErrors } from '../protocol/mutation-result.js';
import type { Logger } from '../core/logger.js';

export interface Filter {
  column: string;
  value: string;
}

/** A filter this session applied: keyed by its column, named in either name space. */
interface ActiveFilter {
  controlPath: string;
  value: string;
  names: { caption: string; designName: string };
}

const ownForm = (e: { formId: string; refFormId?: string }) => e.refFormId ?? e.formId;

/**
 * Wire types of a filter line's value control: `fvc` (FilterValueControl) for text, code,
 * number and date columns, `fsec` (a selection control) for Option and Boolean columns
 * (live BC 23.3: page 9174 "Object Type", Item list "Cost is Adjusted").
 */
const FILTER_VALUE_TYPES = new Set(['fvc', 'fsec']);

type InsertedFilterLine =
  | { kind: 'none' }
  | { kind: 'no-value-control' }
  | { kind: 'unchanged' }
  | { kind: 'dropped'; accepted: string[] }
  | { kind: 'line'; valuePath: string; empty: boolean };

/**
 * The filter line AddLine inserted into `filcPath`. A filter line (flc) holds a column
 * selector (sec) and a value control (fvc or fsec), whose StringValue may be set in the
 * insert or by a PropertyChanged in the same response.
 *
 * On a column that already has a filter line, BC replaces that line's value instead
 * (`FilterLinesController.UpdateTargetFilterExpression`: one expression for the column, so
 * its literal is replaced). Live cronus29 (#65, Payment Terms "Code" COD then CM): the
 * inserted line comes with no column selected (sec `CurrentIndex: -1`) and no value
 * control, is removed again in the same response, and the existing line's value control
 * echoes the new value. No echo means the value did not change (BC echoes only a changed
 * value), so the column was already filtered on it.
 */
function insertedFilterLine(events: readonly BCEvent[], filcPath: string, formId: string): InsertedFilterLine {
  const inserted = events.find((e): e is ControlInsertedEvent =>
    e.type === 'ControlInserted' && e.controlPath === filcPath && ownForm(e) === formId);
  if (!inserted) return { kind: 'none' };
  const children = (inserted.control['Children'] as Array<Record<string, unknown>> | undefined) ?? [];
  const valueIndex = children.findIndex(c => FILTER_VALUE_TYPES.has(c['t'] as string));
  if (valueIndex < 0) {
    const selector = children.find(c => c['t'] === 'sec');
    if (children.length !== 1 || selector?.['CurrentIndex'] !== -1) return { kind: 'no-value-control' };
    const linePath = new RegExp(`^${filcPath.replace(/[[\]]/g, '\\$&')}/c\\[(\\d+)\\]/c\\[\\d+\\]$`);
    let merged: { valuePath: string; value: unknown } | undefined;
    for (const e of events) {
      if (e.type !== 'PropertyChanged' || ownForm(e) !== formId || !('StringValue' in e.changes)) continue;
      const m = linePath.exec(e.controlPath);
      if (m && Number(m[1]) !== inserted.index) merged = { valuePath: e.controlPath, value: e.changes['StringValue'] };
    }
    return merged ? { kind: 'line', valuePath: merged.valuePath, empty: !merged.value } : { kind: 'unchanged' };
  }
  // BC took the line back: it knows no such value for the column, reports nothing against it and
  // refills the list UNFILTERED (live BC Online 29.x, German: "true" on a Boolean column whose
  // values are "Ja" / "Nein"). A line the column had goes first, which moves this one up.
  let position: number | undefined = inserted.index;
  for (const e of events.slice(events.indexOf(inserted) + 1)) {
    if (position === undefined || e.type !== 'ControlRemoved' || e.controlPath !== filcPath || ownForm(e) !== formId) continue;
    position = e.index === position ? undefined : e.index < position ? position - 1 : position;
  }
  if (position === undefined) {
    const items = (children[valueIndex]!['Items'] as Array<{ Text?: unknown }> | undefined) ?? [];
    return { kind: 'dropped', accepted: items.map(i => i.Text).filter((t): t is string => typeof t === 'string' && t.trim() !== '') };
  }
  const valuePath = `${filcPath}/c[${inserted.index}]/c[${valueIndex}]`;
  let value = children[valueIndex]!['StringValue'];
  for (const e of events) {
    if (e.type === 'PropertyChanged' && e.controlPath === valuePath && ownForm(e) === formId && 'StringValue' in e.changes) {
      value = e.changes['StringValue'];
    }
  }
  return { kind: 'line', valuePath, empty: !value };
}

/**
 * True when the SaveValue response does not echo a non-empty value for the filter value
 * control at `path`. BC echoes a value that changed (`LogicalControlObserver`), and this
 * one changes from '' (live BC 23.3: fvc echoes StringValue, ResolvedFilterValue and
 * UserTypedFilterValue; fsec echoes StringValue + SelectedIndexes, as the caption for one
 * item ("Table", "No") and as ordinals for several ("Table|Page" -> "1|8", "<>Table" ->
 * every other ordinal)).
 */
function emptyValueAfter(events: readonly BCEvent[], path: string, formId: string): boolean {
  let value: unknown;
  for (const e of events) {
    if (e.type === 'PropertyChanged' && e.controlPath === path && ownForm(e) === formId && 'StringValue' in e.changes) {
      value = e.changes['StringValue'];
    }
  }
  return !value;
}

/**
 * What BC reported against the filter, or undefined. A value BC cannot use is no RPC error:
 * `FilterLogicalControl.ExecuteFilterCore` catches the DataBindingException, empties the list
 * and records a validation result on the filter control (severity Warning,
 * `DataBindingException.CreateValidationResultItem`), so it read as "no records found"
 * (decompiled BC 28.0). Any result on the filter control itself counts (also the Info "could not
 * be executed"); below it, on a line or its value, only an Error, since a Warning there is BC's
 * answer to an unknown option. Results elsewhere (a FactBox failing on the new current row) are
 * not about the filter.
 */
function filterRefusal(events: BCEvent[], filcPath: string, formId: string): string | undefined {
  const at = (match: (path: string) => boolean) => extractValidationErrors(
    events.filter(e => e.type === 'PropertyChanged' && ownForm(e) === formId && match(e.controlPath)));
  const item = at(p => p === filcPath)[0] ?? at(p => p.startsWith(`${filcPath}/`)).find(v => v.Severity === 'Error');
  return item?.Description;
}

/** BC refilled the list: a full DataRefreshChange, sent for every refill even with equal rows (`LogicalControlDataObserver`, collection Reset). */
const refilled = (events: readonly BCEvent[], repeaterPath: string, formId: string) =>
  events.some(e => e.type === 'DataLoaded' && !e.currentRowOnly && e.controlPath === repeaterPath && ownForm(e) === formId);

/**
 * BC says the list is filtered: the column's `IsFiltered`, or a new `UserFilter` on the form. A
 * refill alone does not prove it (see `dropped`). `UserFilter` is BC 29 only (live BC Online 29.x: a
 * second filter on a filtered column changes only that); BC 28's LogicalFormObserver has no such
 * property (decompiled 28.0), so there the column's `IsFiltered` is the only proof (not run live).
 */
const reportsFilter = (events: readonly BCEvent[], columnPath: string, formId: string) =>
  events.some(e => e.type === 'PropertyChanged' && ownForm(e) === formId
    && ((e.controlPath === columnPath && e.changes['IsFiltered'] === true) || (e.controlPath === 'server:' && !!e.changes['UserFilter'])));

const activeKey = (pageContextId: string, sectionId?: string) => `${pageContextId}|${sectionId ?? 'header'}`;

const notApplied = (f: Filter, why: string) =>
  new ProtocolError(`BC did not apply the filter '${f.value}' on '${f.column}': ${why.replace(/\.$/, '')}. No rows are returned.`);
/** The same for a value BC cannot use: the caller's input, not a protocol fault to retry or report. */
const badValue = (f: Filter, why: string) => new ProtocolError(notApplied(f, why).message, undefined, 'INPUT_VALIDATION_ERROR');

/**
 * The error for two filters of one call on the same column, or undefined. BC keeps one filter per
 * column, so the second would replace the first and widen the rows (live BC Online 29.x: "No."
 * 1003, then 1002..1005, returned four rows). Compared by the column id sent to BC: names match
 * without case, and two columns can show the same table field. Unresolved names are left to
 * `applyFilters`.
 */
export function repeatedFilterColumn(columns: readonly RepeaterColumnNode[], filters: readonly Filter[], keyBy?: KeyBy): BCError | undefined {
  const seen = new Set<string>();
  for (const filter of filters) {
    const picked = pickColumn(columns, filter.column, keyBy, 'Filter column not found');
    if (isErr(picked)) continue;
    const id = picked.value.columnBinder?.path ?? picked.value.controlPath;
    if (seen.has(id)) {
      return new InputValidationError([{ path: 'filters', message: `Two filters on the same column ('${filter.column}'): BC keeps one filter per column, so the second would replace the first. Combine them in one value with BC's syntax: '1002..1005&1003' (and), '1002|1003' (or). No filter was sent.` }]);
    }
    seen.add(id);
  }
  return undefined;
}

export class FilterService {
  /** Page contexts this session added a filter to, so close_page can clear it first (#57). */
  private readonly filtered = new Set<string>();
  /** Filters applied per page context + section, echoed by bc_read_data. */
  private readonly active = new Map<string, ActiveFilter[]>();

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {}

  async applyFilter(pageContextId: string, column: string, value: string, sectionId?: string, keyBy?: KeyBy): Promise<Result<PageContext, BCError>> {
    return this.applyFilters(pageContextId, [{ column, value }], sectionId, keyBy);
  }

  /**
   * `answers` collects the events BC answered with (messages, warnings, dialogs).
   * `mustNarrow`: fail unless BC shows it filtered the list. A value BC cannot use is a warning on
   * the filter otherwise, and BC skips the filter without a word when the current row cannot be
   * left (`OnFilterLineValueChangedCore` -> `CanExecuteFilter`), so the rows stay unfiltered. For
   * a caller that must not pass unfiltered rows on (bc_open_page). bc_read_data leaves it off on
   * purpose: its caller holds an open page and gets BC's own answer, 0 rows with the warning in
   * `validationWarnings`; bc_open_page has no page to hand back, so there the value is an error.
   */
  async applyFilters(pageContextId: string, filters: Filter[], sectionId?: string, keyBy?: KeyBy, answers: BCEvent[] = [], mustNarrow = false): Promise<Result<PageContext, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return err(new InputValidationError([{ path: 'filters', message: 'the section has no rows to filter. Nothing was sent.' }]));

    const initialFilterPath = filterControlPath(resolved.form.root);
    if (!initialFilterPath) {
      return err(new ProtocolError('Page has no FilterLogicalControl (filc) -- cannot filter'));
    }

    // BC's AddLine sets the value only when it is not empty (FilterInteraction.AddFilterLine),
    // so an empty value adds a blank line and leaves the column's filter in place.
    const empty = filters.find(f => f.value === '');
    if (empty) {
      return err(new InputValidationError([{ path: 'filters', message: `Filter value for '${empty.column}' is empty: BC ignores an empty filter value, so it cannot remove a filter. Pass clearFilters: true to remove the filters, then the ones to keep. Nothing was sent.` }]));
    }

    for (const filter of filters) {
      const currentCtx = this.repo.get(pageContextId);
      if (!currentCtx) return err(new ProtocolError('State lost during filter application'));

      const currentResolved = resolveSection(currentCtx, sectionId);
      if ('error' in currentResolved) return err(new SectionNotFoundError(currentResolved.error, currentResolved.availableSections));
      if (!currentResolved.repeater) return err(new ProtocolError('State lost during filter application'));

      const fpath = filterControlPath(currentResolved.form.root);
      if (!fpath) return err(new ProtocolError('FilterControlPath lost during filter application'));

      // Resolve column on the RepeaterNode by caption (keyBy 'designName': by design name)
      const picked = pickColumn(currentResolved.repeater.columns, filter.column, keyBy, 'Filter column not found');
      if (isErr(picked)) return picked;
      const column = picked.value;
      const columnBinderPath = column.columnBinder?.path;
      if (!columnBinderPath) {
        return err(new ProtocolError(`Column ${filter.column} has no columnBinderPath for filtering`));
      }

      const addLineInteraction: FilterInteraction = {
        type: 'Filter',
        formId: currentResolved.form.formId,
        controlPath: fpath,
        filterOperation: FilterOperation.AddLine,
        filterColumnId: columnBinderPath,
        filterValue: filter.value,
      };
      this.logger.info(`[Filter] Filter(AddLine) on ${fpath}, column=${columnBinderPath}, value="${filter.value}"`);
      this.logger.info(`[Filter] repeater.controlPath=${currentResolved.repeater.controlPath}, formId=${currentResolved.form.formId}`);

      const addResult = await this.session.invoke(
        addLineInteraction,
        (event) => event.type === 'InvokeCompleted' || event.type === 'DataLoaded',
      );
      if (isErr(addResult)) return addResult;
      this.repo.applyToPage(pageContextId, addResult.value);
      answers.push(...addResult.value);
      const raised = raisedError(addResult.value);
      if (raised) return err(raised);
      this.filtered.add(pageContextId);
      // The caller reports the dialog (in `answers`); nothing more can be sent before it is answered.
      if (awaitsAnswer(addResult.value)) return ok(this.repo.get(pageContextId) ?? currentCtx);

      // BC 23.3 adds the line but ignores FilterValue (live: the
      // inserted line's value control comes back with StringValue '' and the rows stay
      // unfiltered), while BC28 sets it in the same AddLine. Typing the value into that
      // control (SaveValue) runs the filter on both. So when BC reports the new line with an
      // empty value, write it there; otherwise the filter would silently not apply.
      const own = [...addResult.value];
      const refused = mustNarrow && filterRefusal(addResult.value, fpath, currentResolved.form.formId);
      if (refused) return err(badValue(filter, refused));
      const line = insertedFilterLine(addResult.value, fpath, currentResolved.form.formId);
      if (line.kind === 'none') {
        // AddLine inserts nothing when an empty line for the column is already there (live
        // BC 23.3: a second AddLine after an empty one answers with no change at all), and
        // then applies nothing either. An earlier call that failed after its AddLine leaves
        // such a line behind.
        const said = allMessages(addResult.value).map(m => m.text).join(' ');
        return err(new ProtocolError(`BC added no filter line for '${filter.column}', so the filter was not applied (the page already has an empty filter line for that column, e.g. from an earlier call that failed). Pass clearFilters: true together with the filters.${said ? ` BC said: ${said}` : ''}`));
      }
      if (line.kind === 'dropped') {
        // The filter the column had is gone too (live: UserFilter '', IsFiltered false).
        const key = activeKey(pageContextId, sectionId);
        this.active.set(key, (this.active.get(key) ?? []).filter(f => f.controlPath !== column.controlPath));
        return err(badValue(filter, `it does not know that value for the column and removed the filter again. ${line.accepted.length > 0 ? `Accepted values: ${line.accepted.map(a => `'${a}'`).join(', ')}` : 'Write the value as the page shows it'}`));
      }
      if (line.kind === 'no-value-control') {
        return err(new ProtocolError(`BC's filter line for '${filter.column}' has no value control this server recognises (fvc or fsec), so the filter was not applied.`));
      }
      if (line.kind === 'line' && line.empty) {
        const valuePath = line.valuePath;
        this.logger.info(`[Filter] AddLine left ${valuePath} empty; SaveValue "${filter.value}"`);
        const saveResult = await this.session.invoke(
          { type: 'SaveValue', formId: currentResolved.form.formId, controlPath: valuePath, newValue: filter.value },
          (event) => event.type === 'InvokeCompleted' || event.type === 'DataLoaded',
        );
        if (isErr(saveResult)) return saveResult;
        this.repo.applyToPage(pageContextId, saveResult.value);
        answers.push(...saveResult.value);
        const saveError = raisedError(saveResult.value);
        if (saveError) return err(saveError);
        own.push(...saveResult.value);
        const saveRefused = mustNarrow && filterRefusal(saveResult.value, fpath, currentResolved.form.formId);
        if (saveRefused) return err(badValue(filter, saveRefused));
        if (emptyValueAfter(saveResult.value, valuePath, currentResolved.form.formId)) {
          return err(new ProtocolError(`BC did not take the filter value '${filter.value}' for '${filter.column}': the filter line stayed empty, so the rows are unfiltered.`));
        }
      }
      if (mustNarrow && line.kind !== 'unchanged' && !refilled(own, currentResolved.repeater.controlPath, currentResolved.form.formId)) {
        return err(notApplied(filter, 'BC did not reload the list'));
      }
      if (mustNarrow && line.kind !== 'unchanged' && !reportsFilter(own, column.controlPath, currentResolved.form.formId)) {
        return err(notApplied(filter, 'BC reloaded the list but did not report it as filtered'));
      }
      // A column has one filter line: a filter on a filtered column replaces its value, whichever
      // name space named it (the column's controlPath is the identity).
      const key = activeKey(pageContextId, sectionId);
      const others = (this.active.get(key) ?? []).filter(f => f.controlPath !== column.controlPath);
      this.active.set(key, [...others, {
        controlPath: column.controlPath,
        value: filter.value,
        names: { caption: keyBy === 'designName' ? controlName(column.properties) : filter.column, designName: controlName(column.properties, 'designName') },
      }]);
    }

    const updatedCtx = this.repo.get(pageContextId);
    if (!updatedCtx) return err(new ProtocolError('State lost after filter'));
    this.logger.info(`[Filter] Filters applied on ${pageContextId}: ${filters.map(f => `${f.column}=${f.value}`).join(', ')}`);
    return ok(updatedCtx);
  }

  /** True when this session added a filter to the page context that clearFilters has not removed. */
  hasFilters(pageContextId: string): boolean {
    return this.filtered.has(pageContextId);
  }

  /** Drops what is kept for a page context that is gone, also when its filters could not be cleared. */
  forget(pageContextId: string): void {
    this.filtered.delete(pageContextId);
    for (const key of this.active.keys()) if (key.startsWith(`${pageContextId}|`)) this.active.delete(key);
  }

  /** The filters this session applied to the section that clearFilters has not removed, in order. */
  activeFilters(pageContextId: string, sectionId?: string, keyBy?: KeyBy): Filter[] {
    return (this.active.get(activeKey(pageContextId, sectionId)) ?? [])
      .map(f => ({ column: keyBy === 'designName' ? f.names.designName : f.names.caption, value: f.value }));
  }

  async clearFilters(pageContextId: string, sectionId?: string, answers: BCEvent[] = []): Promise<Result<PageContext, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return err(new InputValidationError([{ path: 'clearFilters', message: 'the section has no rows, so no filters. Nothing was sent.' }]));

    const formId = resolved.form.formId;
    const fpath = filterControlPath(resolved.form.root);

    // Reset alone does not clear a filter the session keeps (#57). BC stores every executed
    // filter per page for the session (FormFilterPersistencePattern.FilterExecuted ->
    // FormFilterStorage.SaveModified) and applies it to the page's UserFilter when the page
    // opens again, with no filter line; Reset (ApplySessionFilters(applyOriginal)) restores
    // the stored "original", which then holds it too (live cronus291, page 143: a filter
    // active at close_page survived reopen + Reset). So, with a filter control:
    //   1. Reset: removes the filter lines (ChildRemoved per line).
    //   2. Execute on the LogicalForm with UserFilter '': BindingManager.UserFilter.Clear()
    //      + refill (FilterInteraction.ExecuteFilter), clears the stored filter from the view.
    //   3. Execute on the filter control: raises FilterExecuted, so the session stores the
    //      now-empty filters and the page opens unfiltered next time.
    // Page-defined filters (SourceTableView, AL SetFilter) are not in UserFilter and stay.
    const steps: FilterInteraction[] = fpath
      ? [
          { type: 'Filter', formId, controlPath: fpath, filterOperation: FilterOperation.Reset },
          { type: 'Filter', formId, controlPath: 'server:', filterOperation: FilterOperation.Execute, userFilter: '' },
          { type: 'Filter', formId, controlPath: fpath, filterOperation: FilterOperation.Execute, filterColumnId: '', filterValue: '' },
        ]
      : [{ type: 'Filter', formId, controlPath: resolved.repeater.controlPath, filterOperation: FilterOperation.Reset }];
    for (const step of steps) {
      const result = await this.session.invoke(
        step,
        (event) => event.type === 'InvokeCompleted' || event.type === 'DataLoaded',
      );
      if (isErr(result)) return result;
      this.repo.applyToPage(pageContextId, result.value);
      answers.push(...result.value);
      const raised = raisedError(result.value);
      if (raised) return err(raised);
    }
    this.filtered.delete(pageContextId);
    this.active.delete(activeKey(pageContextId, sectionId));

    const updatedCtx = this.repo.get(pageContextId);
    if (!updatedCtx) return err(new ProtocolError('State lost after clear'));
    this.logger.info(`[Filter] Filters cleared on ${pageContextId}`);
    return ok(updatedCtx);
  }
}
