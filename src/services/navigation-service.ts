import { v4 as uuid } from 'uuid';
import { ok, err, isErr, isOk, type Result } from '../core/result.js';
import { ProtocolError, InvalidBookmarkError, PageContextNotFoundError, SectionNotFoundError } from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type { SetCurrentRowInteraction, InvokeActionInteraction, LoadFormInteraction } from '../protocol/types.js';
import { SystemAction } from '../protocol/types.js';
import { resolveSection, resolveSectionId } from '../protocol/section-resolver.js';
import type { KeyBy } from '../protocol/form-views.js';
import { isInvalidBookmarkError } from '../session/rpc-error-classifier.js';
import type { Logger } from '../core/logger.js';
import { ChildFormHydrationStrategy } from './strategies/child-form-hydration.js';

export class NavigationService {
  private readonly childFormHydration: ChildFormHydrationStrategy;

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {
    this.childFormHydration = new ChildFormHydrationStrategy(session, repo, logger);
  }

  /** Select a single row by bookmark (positions the cursor without opening). */
  async selectRow(pageContextId: string, bookmark: string, sectionId?: string, keyBy?: KeyBy): Promise<Result<PageContext, ProtocolError>> {
    const section = resolveSectionId(this.repo.get(pageContextId), sectionId, keyBy);
    if (isErr(section)) return section;
    return this.selectRows(pageContextId, [bookmark], section.value);
  }

  /**
   * Select N rows. The anchor (current row) is bookmarks[0] — which is always a
   * member of the set, satisfying BC's "current row must be in SelectedRows"
   * requirement for selection-consuming actions (DeleteAction etc.). Non-anchor
   * bookmarks not in BC's loaded rows are silently skipped by BC; a stale ANCHOR
   * makes BC throw InvalidBookmarkException and end the session (#48), so an anchor
   * missing from the section's rows (which mirror BC's loaded rows) is refused locally
   * with nothing sent.
   */
  async selectRows(pageContextId: string, bookmarks: string[], sectionId?: string): Promise<Result<PageContext, ProtocolError>> {
    if (bookmarks.length === 0) return err(new ProtocolError('selectRows requires at least one bookmark.'));
    const anchor = bookmarks[0]!;
    // Anchor-membership invariant (defensive; holds by construction here).
    if (!bookmarks.includes(anchor)) return err(new ProtocolError('Internal: anchor not in selection set.'));

    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return err(new ProtocolError('Page has no repeater'));
    if (!resolved.rows.some(r => r.bookmark === anchor)) {
      return err(new InvalidBookmarkError(anchor, { pageContextId }, false));
    }

    const interaction: SetCurrentRowInteraction = {
      type: 'SetCurrentRow',
      formId: resolved.form.formId,
      controlPath: resolved.repeater.controlPath,
      key: anchor,
      rowsToSelect: bookmarks,
    };

    const result = await this.session.invoke(
      interaction,
      (event) => event.type === 'InvokeCompleted',
    );
    if (isErr(result)) {
      if (isInvalidBookmarkError(result.error.message)) {
        return err(new InvalidBookmarkError(anchor, { pageContextId }));
      }
      return result;
    }
    this.repo.applyToPage(pageContextId, result.value);
    return ok(this.repo.get(pageContextId)!);
  }

  /** Drill down: select row + InvokeAction(Edit=40). Returns the new page's context. */
  async drillDown(
    pageContextId: string,
    bookmark: string,
    section?: string,
    keyBy?: KeyBy,
  ): Promise<Result<{ sourcePageContextId: string; targetPageContext: PageContext }, ProtocolError>> {
    const named = resolveSectionId(this.repo.get(pageContextId), section, keyBy);
    if (isErr(named)) return named;
    const sectionId = named.value;
    // Step 1: Select the row
    const selectResult = await this.selectRow(pageContextId, bookmark, sectionId);
    if (isErr(selectResult)) return selectResult;

    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new ProtocolError('State lost after select'));
    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return err(new ProtocolError('Page has no repeater'));

    // Step 2: InvokeAction with SystemAction.Edit (40) -- opens the card page
    // controlPath must point to a cell in the current repeater row via the 'cr' segment,
    // NOT to an action button. BC's GetContextActionToExecute calls DefaultAction on the
    // resolved control, which traverses up to the template row's Edit action.
    // Using action button paths is fragile -- they shift when BC rearranges actions after
    // row selection, causing ArgumentOutOfRangeException.
    // Verified from decompiled: RepeaterControl.ResolvePathName("cr") -> CurrentRowViewport
    const editControlPath = resolved.repeater.controlPath + '/cr/c[0]';

    const editInteraction: InvokeActionInteraction = {
      type: 'InvokeAction',
      formId: resolved.form.formId,
      controlPath: editControlPath,
      systemAction: SystemAction.Edit,
    };

    const editResult = await this.session.invoke(
      editInteraction,
      (event) => event.type === 'FormCreated' || event.type === 'InvokeCompleted',
    );

    if (isErr(editResult)) return editResult;

    const events = editResult.value;
    // The new page appears as a FormCreated event for a different form than the source
    const formCreated = events.find(e => e.type === 'FormCreated' && e.formId !== resolved.form.formId);

    if (!formCreated || formCreated.type !== 'FormCreated') {
      return err(new ProtocolError('No new form opened after drill-down'));
    }

    // Create a new page context for the target
    const targetPageContextId = `session:page:drilldown:${uuid().substring(0, 8)}`;
    this.repo.create(targetPageContextId, formCreated.formId);
    this.repo.applyToPage(targetPageContextId, events);

    // Also apply events to source page (its ownedFormIds need updating)
    this.repo.applyToPage(pageContextId, events);

    // Load data for the drilled-down card page
    // Without this, field values are empty (verified from decompiled EditLogicalControl.ObjectValue)
    const loadInteraction: LoadFormInteraction = {
      type: 'LoadForm',
      formId: formCreated.formId,
      loadData: true,
      delayed: false,
    };

    const loadResult = await this.session.invoke(
      loadInteraction,
      (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged',
    );

    if (isOk(loadResult)) {
      this.repo.applyToPage(targetPageContextId, loadResult.value);
    }

    // Discover and load the target's child forms (lines subpage, FactBoxes) from
    // the drill-down FormCreated's control tree, so a drilled-into document card
    // exposes its 'lines' section just like a page opened directly via
    // bc_open_page. Without this, drill-down targets had a 'header' section only.
    await this.childFormHydration.hydrate(targetPageContextId, events);

    const targetCtx = this.repo.get(targetPageContextId);
    if (!targetCtx) return err(new ProtocolError('Failed to create target page context'));

    this.logger.info(`Drilled down from ${pageContextId} to ${targetPageContextId}`);
    return ok({ sourcePageContextId: pageContextId, targetPageContext: targetCtx });
  }
}
