// src/services/sort-service.ts
//
// Sorts a list-page repeater by a named column via the BC SortColumn
// interaction (SystemAction 470). The rcc (RepeaterColumnHeader) node for
// the column is resolved by caption match, same pattern as FilterService.
//
// Reference: SortColumnAction.cs, SortOrder.cs, ClientSortOrder.cs
// (decompiled Microsoft.Dynamics.Framework.UI / BC28).

import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, ProtocolError, PageContextNotFoundError, SectionNotFoundError, type BCError } from '../core/errors.js';
import { raisedError } from '../protocol/error-classifier.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type { BCEvent, SortColumnInteraction } from '../protocol/types.js';
import { resolveSection } from '../protocol/section-resolver.js';
import { pickColumn, controlName, type KeyBy } from '../protocol/form-views.js';
import type { Logger } from '../core/logger.js';

export type SortDirection = 'asc' | 'desc';

export class SortService {
  private readonly current = new Map<string, { names: { caption: string; designName: string }; direction: SortDirection }>();

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {}

  /**
   * Sort the repeater of `sectionId` by `columnName` in the given direction.
   *
   * Resolves the rcc node by case-insensitive caption match over
   * `repeater.columns`. Returns a ProtocolError if the column is not found
   * (with `availableColumns` in context) or if BC rejects the sort invoke.
   *
   * A successful sort triggers a DataLoaded event that resets the BC viewport
   * to the top of the sorted result set. The caller should re-materialize
   * scroll ranges after calling this.
   */
  async applySort(
    pageContextId: string,
    columnName: string,
    direction: SortDirection,
    sectionId?: string,
    keyBy?: KeyBy,
    answers: BCEvent[] = [],
  ): Promise<Result<PageContext, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return err(new InputValidationError([{ path: 'sort', message: 'the section has no rows to sort. Nothing was sent.' }]));

    // Resolve the rcc column node by caption (case-insensitive), same as FilterService.
    const picked = pickColumn(resolved.repeater.columns, columnName, keyBy, 'Sort column not found');
    if (isErr(picked)) return picked;
    const column = picked.value;

    // SortOrder enum: Ascending=1, Descending=2
    // Reference: Microsoft.Dynamics.Framework.UI.SortOrder (decompiled BC28).
    const sortOrder: 1 | 2 = direction === 'asc' ? 1 : 2;

    const interaction: SortColumnInteraction = {
      type: 'SortColumn',
      formId: resolved.form.formId,
      controlPath: column.controlPath,
      sortOrder,
    };

    this.logger.info(`[Sort] SortColumn on ${column.controlPath} (column="${columnName}", direction=${direction}, sortOrder=${sortOrder})`);

    const result = await this.session.invoke(
      interaction,
      (event) => event.type === 'InvokeCompleted' || event.type === 'DataLoaded',
    );
    if (isErr(result)) return result;
    this.repo.applyToPage(pageContextId, result.value);
    answers.push(...result.value);
    const raised = raisedError(result.value);
    if (raised) return err(raised);

    const updatedCtx = this.repo.get(pageContextId);
    if (!updatedCtx) return err(new ProtocolError('State lost after sort'));
    this.current.set(sortKey(pageContextId, sectionId), {
      names: { caption: column.properties.caption ?? columnName, designName: controlName(column.properties, 'designName') },
      direction,
    });
    this.logger.info(`[Sort] Sort applied: ${columnName} ${direction}`);
    return ok(updatedCtx);
  }

  /**
   * The sort this session last applied to the section, or null (BC's default order). BC keeps a
   * sort through a filter reset (recorded flow: clearFilters left Name desc in place).
   * ponytail: entries of closed pages are never dropped; a few bytes per page context.
   */
  currentSort(pageContextId: string, sectionId?: string, keyBy?: KeyBy): { column: string; direction: SortDirection } | null {
    const s = this.current.get(sortKey(pageContextId, sectionId));
    return s ? { column: keyBy === 'designName' ? s.names.designName : s.names.caption, direction: s.direction } : null;
  }
}

const sortKey = (pageContextId: string, sectionId?: string) => `${pageContextId}|${sectionId ?? 'header'}`;
