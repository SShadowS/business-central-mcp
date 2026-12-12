import { isOk, isErr, ok, err, type Result } from '../core/result.js';
import { ProtocolError, PageContextNotFoundError, SectionNotFoundError, TabNotFoundError } from '../core/errors.js';
import type { DataService } from '../services/data-service.js';
import type { FilterService } from '../services/filter-service.js';
import type { SortService } from '../services/sort-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { buildSection, toSectionField, type Section, type SectionField } from '../protocol/section-dto.js';
import { resolveSection } from '../protocol/section-resolver.js';
import { addIns as treeAddIns, fields as treeFields, fieldName, groupVisibility as treeGroupVisibility } from '../protocol/form-views.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import type { AddInScriptScanner } from '../services/addin-scripts.js';

export interface ReadDataInput {
  pageContextId: string;
  section?: string;
  tab?: string;
  clearFilters?: boolean;
  filters?: Array<{ column: string; value: string }>;
  sort?: { column: string; direction: 'asc' | 'desc' };
  columns?: string[];
  range?: { offset: number; limit: number };
  /** Include the section's actions (bc_open_page already returned them). */
  includeActions?: boolean;
  /** List each add-in's events, scanned from its scripts. */
  includeAddInEvents?: boolean;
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
   * Names in `columns` that match no column or field of the section. BC sends no control and
   * no value for a field the page's AL declares `Visible = false` (it builds a placeholder
   * until the field is requested), so such a field lands here, not in the result.
   */
  columnsNotFound?: string[];
}

export class ReadDataOperation {
  constructor(
    private readonly dataService: DataService,
    private readonly filterService: FilterService,
    private readonly sortService: SortService,
    private readonly repo: PageContextRepository,
    private readonly addInScripts?: AddInScriptScanner,
  ) {}

  async execute(input: ReadDataInput): Promise<Result<ReadDataOutput, ProtocolError>> {
    const sectionId = input.section ?? 'header';

    // Fast-fail for unknown pageContextId before any service calls.
    if (!this.repo.get(input.pageContextId)) {
      return err(new PageContextNotFoundError(input.pageContextId));
    }

    if (input.clearFilters) {
      const clearResult = await this.filterService.clearFilters(input.pageContextId, input.section);
      if (isErr(clearResult)) return clearResult;
    }

    if (input.filters && input.filters.length > 0) {
      const filterResult = await this.filterService.applyFilters(input.pageContextId, input.filters, input.section);
      if (isErr(filterResult)) return filterResult;
    }

    // Sort is applied after clearFilters+filters and before scroll-range
    // materialization. A sort resets the BC viewport to the top of the sorted
    // result, so any prior scroll offset is discarded (which is correct: the
    // caller's range is applied to the freshly sorted result set).
    if (input.sort) {
      const sortResult = await this.sortService.applySort(input.pageContextId, input.sort.column, input.sort.direction, input.section);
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
        while (rowsLen < needed) {
          const scrollResult = await this.dataService.scrollRepeater(input.pageContextId, 1, input.section);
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

    const section = buildSection(ctx, sectionId);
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
      const tabsResult = this.dataService.getTabs(input.pageContextId, input.section);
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
      const found = new Set<string>();
      if (materialized.rows) {
        // A column counts as found when the repeater has it, even if no loaded row has a cell.
        const resolvedForCols = resolveSection(ctx, sectionId);
        if (!('error' in resolvedForCols) && resolvedForCols.repeater) {
          for (const c of resolvedForCols.repeater.columns) {
            const cap = (c.properties.caption ?? '').toLowerCase();
            if (wanted.has(cap)) found.add(cap);
          }
        }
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
        if (materialized.cellActions) {
          const cellActions = materialized.cellActions.filter(c => wanted.has(c.column.toLowerCase()));
          const { cellActions: _dropped, ...rest } = materialized;
          materialized = cellActions.length > 0 ? { ...rest, cellActions } : rest;
        }
      }
      if (materialized.fields) {
        const shown = materialized.fields.filter(f => wanted.has(f.name.toLowerCase()));
        for (const f of shown) found.add(f.name.toLowerCase());
        // A named field the page builds but does not show (Visible false at runtime, or in a
        // hidden group): BC still sends its value (LogicalControlSerializer writes StringValue
        // whatever Visible is), so return it, marked hidden.
        const hidden: SectionField[] = [];
        const resolvedForFields = resolveSection(ctx, sectionId);
        if (!('error' in resolvedForFields)) {
          const root = resolvedForFields.form.root;
          const groupVis = treeGroupVisibility(root);
          for (const node of treeFields(root)) {
            const name = fieldName(node).toLowerCase();
            if (!name || !wanted.has(name) || found.has(name)) continue;
            if (isEffectivelyVisible(root, node.controlPath, groupVis)) continue;
            found.add(name);
            hidden.push({ ...toSectionField(node), hidden: true });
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
        filters: this.filterService.activeFilters(input.pageContextId, input.section),
        sort: this.sortService.currentSort(input.pageContextId, input.section),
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

    return ok({ section: materialized, stateVersion: ctx.generation, ...(columnsNotFound ? { columnsNotFound } : {}) });
  }
}
