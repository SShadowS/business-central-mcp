import { isOk, isErr, ok, err, type Result } from '../core/result.js';
import { PageContextNotFoundError, SectionNotFoundError, TabNotFoundError, type BCError } from '../core/errors.js';
import type { DataService } from '../services/data-service.js';
import { repeatedFilterColumn, type FilterService } from '../services/filter-service.js';
import type { SortService } from '../services/sort-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import { buildSection, toSectionField, type Section, type SectionField } from '../protocol/section-dto.js';
import { resolveSection, resolveSectionId } from '../protocol/section-resolver.js';
import { addIns as treeAddIns, fields as treeFields, fieldName, groupVisibility as treeGroupVisibility, pickColumn, tabs as treeTabs, type KeyBy } from '../protocol/form-views.js';
import { buildBinderToCaptionMap, toRepeaterColumn } from '../protocol/row-mapping.js';
import { ancestorGroupPaths } from '../protocol/form-tree-walk.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import type { AddInScriptScanner } from '../services/addin-scripts.js';
import type { BCEvent } from '../protocol/types.js';
import { fieldMessages, raisedError } from '../protocol/error-classifier.js';
import { awaitsAnswer, collectAnswers, extractValidationErrors, type OpenedDialog, type ShownMessage } from '../protocol/mutation-result.js';

export interface ReadDataInput {
  pageContextId: string;
  section?: string;
  tab?: string;
  clearFilters?: boolean;
  filters?: Array<{ column: string; value: string }>;
  sort?: { column: string; direction: 'asc' | 'desc' };
  /** Internal (bc_open_page): fail unless BC shows it refilled the list for each filter. */
  requireFilterRefill?: boolean;
  columns?: string[];
  range?: { offset: number; limit: number };
  /** Include the section's actions (bc_open_page already returned them). */
  includeActions?: boolean;
  /** List each add-in's events, scanned from its scripts. */
  includeAddInEvents?: boolean;
  /** Name space of every field and column name in this call: the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

export interface ReadDataOutput {
  section: Section;
  /**
   * Generation token for the page's current state at the time of this read.
   * Increments each time an event batch mutates the page. Pass as
   * `expectedStateVersion` to bc_write_data / bc_execute_action to detect
   * and reject stale-state writes.
   */
  stateVersion: number;
  /**
   * Names in `columns` that returned nothing from the section (and tab) read: no such column
   * or field there, or a picture column (its cells carry no data). A field the page's AL
   * declares `Visible = false` usually lands here: BC generally builds a placeholder for it and
   * sends no control or value.
   */
  columnsNotFound?: string[];
  /** AL `Message()` texts shown while filtering, sorting or scrolling; absent when none. */
  messages?: ShownMessage[];
  /** What BC rejected, e.g. a filter value the column cannot hold (the rows then do not show that filter); absent when none. */
  validationWarnings?: ReturnType<typeof fieldMessages>;
  /**
   * Dialogs BC opened meanwhile, each answered with bc_respond_dialog; absent when none. The
   * filters, sort or scrolling that were still to come were not sent.
   */
  dialogsOpened?: OpenedDialog[];
}

export class ReadDataOperation {
  constructor(
    private readonly dataService: DataService,
    private readonly filterService: FilterService,
    private readonly sortService: SortService,
    private readonly repo: PageContextRepository,
    private readonly addInScripts?: AddInScriptScanner,
  ) {}

  async execute(input: ReadDataInput): Promise<Result<ReadDataOutput, BCError>> {
    // Fast-fail for unknown pageContextId before any service calls.
    const initial = this.repo.get(input.pageContextId);
    if (!initial) {
      return err(new PageContextNotFoundError(input.pageContextId));
    }
    const section = resolveSectionId(initial, input.section, input.keyBy);
    if (isErr(section)) return section;
    return this.read({ ...input, section: section.value }, initial);
  }

  /** `input.section` is the internal section id here. */
  private async read(input: ReadDataInput, initial: PageContext): Promise<Result<ReadDataOutput, BCError>> {
    const sectionId = input.section ?? 'header';

    // Design names are refused, not guessed, and the refusal says nothing was sent: resolve
    // every filter and sort column before the first clear/filter/sort goes out. Caption mode
    // keeps its first match and its sequence. No section or repeater: the services say so.
    if (input.keyBy === 'designName') {
      const resolved = resolveSection(initial, input.section);
      if (!('error' in resolved) && resolved.repeater) {
        const named: Array<[string, string]> = (input.filters ?? []).map(f => [f.column, 'Filter column not found']);
        if (input.sort) named.push([input.sort.column, 'Sort column not found']);
        for (const [column, notFound] of named) {
          const picked = pickColumn(resolved.repeater.columns, column, input.keyBy, notFound);
          if (isErr(picked)) return picked;
        }
      }
    }

    // Before clearFilters goes out, so a refused call leaves the page's filters as they were.
    if (input.filters && input.filters.length > 1) {
      const target = resolveSection(initial, input.section);
      const repeated = !('error' in target) && target.repeater && repeatedFilterColumn(target.repeater.columns, input.filters, input.keyBy);
      if (repeated) return err(repeated);
    }

    // What BC said to the requests below; a dialog that waits for an answer stops them.
    const answers: BCEvent[] = [];

    // After a row change on the page BC refills its FactBoxes and other parts later, so the rows
    // and values held here can still be the previous record's.
    const refreshed = await this.dataService.refreshPart(input.pageContextId, input.section, answers);
    if (isErr(refreshed)) return refreshed;

    if (input.clearFilters && !awaitsAnswer(answers)) {
      const clearResult = await this.filterService.clearFilters(input.pageContextId, input.section, answers);
      if (isErr(clearResult)) return clearResult;
    }

    if (input.filters && input.filters.length > 0 && !awaitsAnswer(answers)) {
      const filterResult = await this.filterService.applyFilters(input.pageContextId, input.filters, input.section, input.keyBy, answers, input.requireFilterRefill);
      if (isErr(filterResult)) return filterResult;
    }

    // Sort is applied after clearFilters+filters and before scroll-range
    // materialization. A sort resets the BC viewport to the top of the sorted
    // result, so any prior scroll offset is discarded (which is correct: the
    // caller's range is applied to the freshly sorted result set).
    if (input.sort && !awaitsAnswer(answers)) {
      const sortResult = await this.sortService.applySort(input.pageContextId, input.sort.column, input.sort.direction, input.section, input.keyBy, answers);
      if (isErr(sortResult)) return sortResult;
    }

    // For repeater-bearing sections, materialize rows up to the requested range
    // so the resulting Section.rows reflects the slice the caller asked for.
    if (input.range) {
      // One row past the range tells whether more exist (BC never sends a total:
      // LogicalControlObserver.GetChangedPropertyValue has no case for TotalRowCount).
      const needed = input.range.offset + input.range.limit + 1;
      // readRows err is benign here -- buildSection below produces a clearer
      // "Section '<id>' not found" diagnostic for the same root causes.
      const loaded = this.dataService.readRows(input.pageContextId, input.section);
      if (isOk(loaded)) {
        let rowsLen = loaded.value.length;
        while (rowsLen < needed && !awaitsAnswer(answers)) {
          const from = answers.length;
          const scrollResult = await this.dataService.scrollRepeater(input.pageContextId, 1, input.section, answers);
          const raised = raisedError(answers.slice(from));
          if (raised) return err(raised);
          if (!isOk(scrollResult)) break;
          if (scrollResult.value.length <= rowsLen) break;
          rowsLen = scrollResult.value.length;
        }
      }
    }

    // Re-fetch the context AFTER applyFilters / scrollRepeater. The repo
    // replaces the PageContext entry on every event-induced update (immutable
    // updates with structural sharing), so a context captured before those
    // calls is stale and would cause buildSection to project pre-filter /
    // pre-scroll state.
    const ctx = this.repo.get(input.pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(input.pageContextId));

    const section = buildSection(ctx, sectionId, input.keyBy);
    if (!section) {
      // The list rides in the message: ProtocolError context never reaches the MCP client.
      const availableSections = Array.from(ctx.sections.keys());
      return err(new SectionNotFoundError(`Section '${sectionId}' not found. Available sections: ${JSON.stringify(availableSections)}.`, availableSections));
    }

    // The page's actions came with bc_open_page; resending them on every read cost up to
    // 10 KB (Role Center). Ask with includeActions when they may have changed.
    let materialized: Section = section;
    if (!input.includeActions && materialized.actions) {
      const { actions: _actions, ...rest } = materialized;
      materialized = rest;
    }

    if (input.tab && materialized.fields) {
      const tabsResult = this.dataService.getTabs(input.pageContextId, input.section, input.keyBy);
      if (isOk(tabsResult) && tabsResult.value) {
        const matchingTab = tabsResult.value.find(t => t.caption.toLowerCase() === input.tab!.toLowerCase());
        if (!matchingTab) {
          return err(new TabNotFoundError(input.tab, tabsResult.value.map(t => t.caption)));
        }
        const tabFieldCaptions = new Set(matchingTab.fields.map(f => f.caption.toLowerCase()));
        materialized = {
          ...materialized,
          fields: materialized.fields.filter(f => tabFieldCaptions.has(f.name.toLowerCase())),
        };
      }
    }

    let columnsNotFound: string[] | undefined;
    if (input.columns && input.columns.length > 0) {
      const wanted = new Set(input.columns.map(c => c.toLowerCase()));
      // Names that returned something, tracked apart from the filters below.
      const found = new Set<string>();
      const resolvedForCols = resolveSection(ctx, sectionId);
      if (materialized.rows) {
        const anyRows = materialized.rows.length > 0;
        materialized = {
          ...materialized,
          rows: materialized.rows.map(r => ({
            bookmark: r.bookmark,
            cells: Object.fromEntries(Object.entries(r.cells).filter(([k]) => {
              const hit = wanted.has(k.toLowerCase());
              if (hit) found.add(k.toLowerCase());
              return hit;
            })),
          })),
        };
        // With no rows loaded a column still counts as found by its row key (caption, `#2` on
        // a repeated caption). With rows, only a key the rows carry counts: a picture column's
        // cells are dropped, so it returns nothing and is reported.
        if (!anyRows && !('error' in resolvedForCols) && resolvedForCols.repeater) {
          const keys = buildBinderToCaptionMap(resolvedForCols.repeater.columns.map(toRepeaterColumn), input.keyBy);
          for (const key of keys.values()) if (wanted.has(key.toLowerCase())) found.add(key.toLowerCase());
        }
        if (materialized.cellActions) {
          const cellActions = materialized.cellActions.filter(c => wanted.has(c.column.toLowerCase()));
          const { cellActions: _dropped, ...rest } = materialized;
          materialized = cellActions.length > 0 ? { ...rest, cellActions } : rest;
        }
      }
      if (materialized.fields) {
        const shown = materialized.fields.filter(f => wanted.has(f.name.toLowerCase()));
        for (const f of shown) found.add(f.name.toLowerCase());
        // Every named field the page builds but does not show (Visible false at runtime, or
        // in a hidden group), repeated captions included (Sales Order 42: Ship-to and Bill-to
        // "Name"): BC sends its value whatever Visible is (LogicalControlSerializer). Scoped
        // to `tab` like the shown fields.
        const hidden: SectionField[] = [];
        if (!('error' in resolvedForCols)) {
          const root = resolvedForCols.form.root;
          const groupVis = treeGroupVisibility(root);
          const tabList = resolvedForCols.section.kind === 'header' ? treeTabs(root) : [];
          const tabOf = (path: string) => tabList.find(t => path.startsWith(`${t.controlPath}/`))?.caption;
          for (const node of treeFields(root)) {
            const name = fieldName(node, input.keyBy).toLowerCase();
            if (!name || !wanted.has(name)) continue;
            if (isEffectivelyVisible(root, node.controlPath, groupVis)) continue;
            const tab = tabOf(node.controlPath);
            if (input.tab && tab?.toLowerCase() !== input.tab.toLowerCase()) continue;
            found.add(name);
            // BC calculates a FlowField only when it is visible or its own LocalVisible is true
            // (NavExecutionQuery.VisibleFlowField). The published Visible is the effective one,
            // so only a FlowField whose ancestor groups are all visible is surely its own.
            const groupsVisible = ancestorGroupPaths(root, node.controlPath).every(g => groupVis.get(g) !== false);
            const uncalculated = node.properties.flowField === true && node.properties.visible === false && groupsVisible;
            hidden.push({
              ...toSectionField(node, input.keyBy), editable: false, hidden: true,
              ...(uncalculated ? { uncalculated: true as const } : {}),
              ...(tab ? { tab } : {}),
            });
          }
        }
        materialized = { ...materialized, fields: [...shown, ...hidden] };
      }
      const missing = input.columns.filter(c => !found.has(c.toLowerCase()));
      if (missing.length > 0) columnsNotFound = missing;
    }

    if (materialized.rows) {
      // What shapes these rows, so a later read does not silently inherit an earlier call's
      // sort (BC keeps a sort through clearFilters, recorded flow 2026-11-24).
      materialized = {
        ...materialized,
        filters: this.filterService.activeFilters(input.pageContextId, input.section, input.keyBy),
        sort: this.sortService.currentSort(input.pageContextId, input.section, input.keyBy),
      };
    }

    if (input.range && materialized.rows) {
      const end = input.range.offset + input.range.limit;
      materialized = {
        ...materialized,
        rows: materialized.rows.slice(input.range.offset, end),
        hasMore: materialized.rows.length > end,
      };
    }

    if (input.includeAddInEvents && this.addInScripts && materialized.addIns) {
      // addIns follow the section form's add-in nodes in tree order (buildSection).
      const resolved = resolveSection(ctx, sectionId);
      const nodes = 'error' in resolved ? [] : treeAddIns(resolved.form.root);
      const scanner = this.addInScripts;
      materialized = {
        ...materialized,
        addIns: await Promise.all(materialized.addIns.map(async (a, i) => (nodes[i] ? { ...a, events: await scanner.events(nodes[i]) } : a))),
      };
    }

    const { dialogsOpened, messages } = await collectAnswers(this.repo, input.pageContextId, answers);
    const validationWarnings = fieldMessages(extractValidationErrors(answers), this.repo, input.keyBy);
    return ok({
      section: materialized,
      stateVersion: ctx.generation,
      ...(columnsNotFound ? { columnsNotFound } : {}),
      ...(messages.length > 0 ? { messages } : {}),
      ...(validationWarnings.length > 0 ? { validationWarnings } : {}),
      ...(dialogsOpened.length > 0 ? { dialogsOpened } : {}),
    });
  }
}
