import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, PageContextNotFoundError, ProtocolError, type BCError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { BCEvent, BCInteraction } from '../protocol/types.js';
import { FilterOperation } from '../protocol/types.js';
import { raisedError } from '../protocol/error-classifier.js';
import { awaitsAnswer, extractValidationErrors } from '../protocol/mutation-result.js';
import { dataItemFilters, type DataItemFilter, type FilterField, type FilterLine } from '../protocol/report-filters.js';

/** A filter to set on a request page. An empty `value` removes the field's filter. */
export interface ReportFilter {
  dataItem?: string;
  field: string;
  value: string;
}

/** A data item of a request page as the caller sees it. */
export interface DataItemFilters {
  dataItem: string;
  /**
   * The request page's filter lines: the fields the report suggests (value '' = no filter) and the
   * filters in effect, as BC shows them. `flowFilter` marks a FlowFilter ("Limit totals to").
   */
  filters: Array<{ field: string; value: string; flowFilter?: true; options?: string[] }>;
  /** Every field that can be filtered on (only when asked for). */
  fields?: string[];
  /** Every FlowFilter that can be set (only when asked for). */
  flowFilterFields?: string[];
}

interface Planned {
  item: string;
  field: FilterField;
  value: string;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const quoted = (names: readonly string[]) => names.map(n => `'${n}'`).join(', ');
const refused = (message: string) => new InputValidationError([{ path: 'filters', message: `${message} No filter was changed.` }]);

/** What `apply` did. Without `error` and with `notSet` empty, every filter is set. */
export interface AppliedFilters {
  error?: BCError;
  /** The filters of the call BC took before it stopped, in the caller's words. */
  set: ReportFilter[];
  /** The filters never sent, because BC opened a dialog that waits for an answer first. */
  notSet: ReportFilter[];
  /** `clear` was asked for and a dialog stopped it before every filter was removed. */
  clearUnfinished: boolean;
}

/**
 * Reads and sets the data item filters of a report request page (see report-filters.ts).
 *
 * A filter is set the way the web client does it: a value typed into the line's value control
 * (`SaveValue`), after `Filter(AddLine)` for a field that has no line yet. A line's value is the
 * field's filter: `FilterLinesController.OnFilterLineValueChanged` writes it into the data item's
 * filter, and the request page applies the filter control once more when it closes with anything
 * but Cancel (`RequestPageFilterLinesExecutionStrategy`), so nothing else has to be sent before
 * the report runs. `AddLine` alone is not enough for a field that has an empty line, as the
 * request filter fields of a report do: BC then adds no line and sets no value
 * (`FilterInteraction.AddFilterLine` -> `FindEmptyFilterLinesForColumn`). Decompiled BC 29.2.
 */
export class ReportFilterService {
  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {}

  /** The request page's data items with their filter lines; empty when the page has none. */
  describe(pageContextId: string, includeFields = false): DataItemFilters[] {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return [];
    return dataItemFilters(ctx).map(item => ({
      dataItem: item.dataItem,
      filters: item.lines.map(l => ({
        field: l.field,
        value: l.value,
        ...(l.flowFilter ? { flowFilter: true as const } : {}),
        ...(l.options ? { options: [...l.options] } : {}),
      })),
      ...(includeFields ? {
        fields: item.fields.filter(f => !f.flowFilter).map(f => f.caption),
        flowFilterFields: item.fields.filter(f => f.flowFilter).map(f => f.caption),
      } : {}),
    }));
  }

  /**
   * Removes every filter (`clear`), then sets `filters` in order. Every name is resolved before
   * the first request. `answers` collects what BC answered. Stops, without an error, when BC opens
   * a dialog that waits for an answer: `notSet` then names the filters that were never sent, and
   * the caller reports the dialog.
   */
  async apply(pageContextId: string, filters: readonly ReportFilter[], clear: boolean, answers: BCEvent[] = []): Promise<AppliedFilters> {
    const nothing = (error: BCError): AppliedFilters => ({ error, set: [], notSet: [...filters], clearUnfinished: clear });
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return nothing(new PageContextNotFoundError(pageContextId));
    const items = dataItemFilters(ctx);
    if (items.length === 0) {
      // Nothing to clear is no error.
      if (filters.length === 0) return { set: [], notSet: [], clearUnfinished: false };
      return nothing(refused('This request page has no data item filters: the report defines no data item that can be filtered here.'));
    }
    const planned: Planned[] = [];
    for (const filter of filters) {
      const plan = this.plan(items, filter);
      if (isErr(plan)) return nothing(plan.error);
      if (planned.some(p => p.item === plan.value.item && p.field.id === plan.value.field.id)) {
        return nothing(refused(`Two filters on '${filter.field}' of '${plan.value.item}': a field has one filter. Combine them in one value with BC's syntax, e.g. '1000..2000&<>1500' or 'A|B'.`));
      }
      planned.push(plan.value);
    }

    if (clear) {
      for (const item of items) {
        for (const line of item.lines) {
          if (line.value === '') continue;
          const cleared = await this.type(pageContextId, item.dataItem, line.path, '', answers);
          if (isErr(cleared)) return { error: cleared.error, set: [], notSet: [...filters], clearUnfinished: true };
          if (cleared.value === 'dialog') return { set: [], notSet: [...filters], clearUnfinished: this.anyFilter(pageContextId) };
        }
      }
    }
    for (const [i, p] of planned.entries()) {
      const done = await this.set(pageContextId, p, answers);
      if (isErr(done)) return { error: done.error, set: filters.slice(0, i), notSet: filters.slice(i), clearUnfinished: false };
      if (done.value === 'dialog') {
        // The dialog answered this filter's own request: the line says whether BC took the value.
        const taken = this.holds(pageContextId, p) ? i + 1 : i;
        return { set: filters.slice(0, taken), notSet: filters.slice(taken), clearUnfinished: false };
      }
    }
    return { set: [...filters], notSet: [], clearUnfinished: false };
  }

  private anyFilter(pageContextId: string): boolean {
    const ctx = this.repo.get(pageContextId);
    return !!ctx && dataItemFilters(ctx).some(item => item.lines.some(l => l.value !== ''));
  }

  /** Whether the field's line now holds a filter (or none, for a removal). */
  private holds(pageContextId: string, p: Planned): boolean {
    const item = this.current(pageContextId, p.item);
    const filled = !!item && this.linesOf(item, p.field).some(l => l.value !== '');
    return filled === (p.value !== '');
  }

  private plan(items: readonly DataItemFilter[], filter: ReportFilter): Result<Planned, BCError> {
    const named = filter.dataItem;
    const scope = named === undefined ? items : items.filter(i => same(i.dataItem, named));
    if (scope.length === 0) {
      return err(refused(`The request page has no data item '${named}'. Data items: ${quoted(items.map(i => i.dataItem))}.`));
    }
    const hits = scope.flatMap(item => item.fields.filter(f => same(f.caption, filter.field)).map(field => ({ item, field })));
    if (hits.length === 0) {
      const where = scope.length === 1 ? `Data item '${scope[0]!.dataItem}'` : 'No data item of the request page';
      return err(refused(`${where} has no filter field '${filter.field}'. Pass includeFilterFields: true to list the fields of each data item.`));
    }
    if (new Set(hits.map(h => h.item.dataItem)).size > 1) {
      return err(refused(`'${filter.field}' is a filter field of several data items (${quoted(hits.map(h => h.item.dataItem))}). Name one with dataItem.`));
    }
    if (hits.length > 1) {
      // A field and a FlowFilter of one caption: the field wins unless only the FlowFilter has a line.
      const plain = hits.filter(h => !h.field.flowFilter);
      if (plain.length !== 1) return err(refused(`Data item '${hits[0]!.item.dataItem}' has several filter fields captioned '${filter.field}', so the name does not say which one.`));
      return ok({ item: plain[0]!.item.dataItem, field: plain[0]!.field, value: filter.value });
    }
    return ok({ item: hits[0]!.item.dataItem, field: hits[0]!.field, value: filter.value });
  }

  private current(pageContextId: string, dataItem: string): DataItemFilter | undefined {
    const ctx = this.repo.get(pageContextId);
    return ctx ? dataItemFilters(ctx).find(i => i.dataItem === dataItem) : undefined;
  }

  private linesOf(item: DataItemFilter, field: FilterField): FilterLine[] {
    return item.lines.filter(l => l.flowFilter === field.flowFilter && same(l.field, field.caption));
  }

  private async set(pageContextId: string, p: Planned, answers: BCEvent[]): Promise<Result<'done' | 'dialog', BCError>> {
    const item = this.current(pageContextId, p.item);
    if (!item) return err(new ProtocolError(`The request page no longer has the data item '${p.item}'.`));
    const lines = this.linesOf(item, p.field);
    // One line carries the field's filter; a second line on the same field would be combined with it.
    const [target, ...others] = [...lines.filter(l => l.value !== ''), ...lines.filter(l => l.value === '')];
    for (const other of others) {
      if (other.value === '') continue;
      const cleared = await this.type(pageContextId, p.item, other.path, '', answers);
      if (isErr(cleared) || cleared.value === 'dialog') return cleared;
    }
    if (target) {
      if (target.value === p.value) return ok('done');
      return this.type(pageContextId, p.item, target.path, p.value, answers, p.field.caption);
    }
    if (p.value === '') return ok('done');

    this.logger.info(`[ReportFilter] Filter(AddLine) on ${item.filterPath} of form ${item.formId}, column=${p.field.id}`);
    const added = await this.send(pageContextId, {
      type: 'Filter', formId: item.formId, controlPath: item.filterPath,
      filterOperation: FilterOperation.AddLine, filterColumnId: p.field.id, filterValue: p.value,
    }, answers);
    if (isErr(added) || added.value === 'dialog') return isErr(added) ? added : ok('dialog');
    const refusedValue = this.refusal(added.value, item, p.field.caption, p.value);
    if (refusedValue) return err(refusedValue);
    const line = this.linesOf(this.current(pageContextId, p.item) ?? item, p.field)[0];
    if (!line) {
      return err(new ProtocolError(`BC added no filter line for '${p.field.caption}' on '${p.item}', so the filter was not set.`));
    }
    // BC 23.3 adds the line and ignores FilterValue (see filter-service.ts): type it then.
    if (line.value === '') return this.type(pageContextId, p.item, line.path, p.value, answers, p.field.caption);
    return ok('done');
  }

  /** Types `value` into the value control of the line at `linePath` ('' removes the line's filter). */
  private async type(pageContextId: string, dataItem: string, linePath: string, value: string, answers: BCEvent[], field?: string): Promise<Result<'done' | 'dialog', BCError>> {
    const item = this.current(pageContextId, dataItem);
    const line = item?.lines.find(l => l.path === linePath);
    if (!item || !line?.valuePath) return err(new ProtocolError(`The filter line of '${field ?? linePath}' on '${dataItem}' is gone.`));
    if (!line.writable) {
      return err(new InputValidationError([{ path: 'filters', message: `The filter on '${line.field}' of '${dataItem}' is fixed by the report and cannot be changed.` }]));
    }
    this.logger.info(`[ReportFilter] SaveValue on ${line.valuePath} of form ${item.formId} (${line.field})`);
    const saved = await this.send(pageContextId, { type: 'SaveValue', formId: item.formId, controlPath: line.valuePath, newValue: value }, answers);
    if (isErr(saved) || saved.value === 'dialog') return isErr(saved) ? saved : ok('dialog');
    const refusedValue = this.refusal(saved.value, item, line.field, value);
    if (refusedValue) return err(refusedValue);
    const after = this.current(pageContextId, dataItem)?.lines.find(l => l.path === linePath);
    if (value !== '' && (after?.value ?? '') === '') {
      return err(new ProtocolError(`BC did not take the filter '${value}' for '${line.field}' on '${dataItem}': the filter line stayed empty.`));
    }
    if (value === '' && after && after.value !== '') {
      return err(new ProtocolError(`BC kept the filter '${after.value}' on '${line.field}' of '${dataItem}' although it was asked to remove it.`));
    }
    return ok('done');
  }

  private async send(pageContextId: string, interaction: BCInteraction, answers: BCEvent[]): Promise<Result<BCEvent[] | 'dialog', BCError>> {
    const result = await this.session.invoke(interaction, e => e.type === 'InvokeCompleted');
    if (isErr(result)) return result;
    this.repo.applyToPage(pageContextId, result.value);
    answers.push(...result.value);
    if (awaitsAnswer(result.value)) return ok('dialog');
    const raised = raisedError(result.value);
    if (raised) return err(raised);
    return ok(result.value);
  }

  /**
   * BC's complaint about a value it cannot use as a filter (a text on a date field, say): an Error
   * validation result on the data item's form, reported with the answer to the request.
   */
  private refusal(events: BCEvent[], item: DataItemFilter, field: string, value: string): BCError | undefined {
    const own = events.filter(e => e.type === 'PropertyChanged' && (e.refFormId ?? e.formId) === item.formId);
    const problem = extractValidationErrors(own).find(v => v.Severity === 'Error');
    if (!problem) return undefined;
    return new ProtocolError(
      `BC does not accept '${value}' as a filter on '${field}' of '${item.dataItem}': ${(problem.Description ?? '').replace(/\.$/, '')}. The filter is not set.`,
      undefined, 'INPUT_VALIDATION_ERROR');
  }
}
