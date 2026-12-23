import { isOk, ok, err, type Result } from '../core/result.js';
import { CardPartStubError, ProtocolError, type BCError } from '../core/errors.js';
import type { ReadDataOperation } from './read-data.js';
import type { FilterService } from '../services/filter-service.js';
import type { Logger } from '../core/logger.js';
import { resolveSection, sectionIdFor } from '../protocol/section-resolver.js';
import type { PageContext } from '../protocol/page-context.js';
import type { Answers, OpenedDialog, ShownMessage } from '../protocol/mutation-result.js';
import type { OpenedPageContext, PageService } from '../services/page-service.js';
import { buildAllSections, type Section } from '../protocol/section-dto.js';
import { fields as treeFields, cues as treeCues, type KeyBy } from '../protocol/form-views.js';

/** The AL page name of a form (its caption may come from the current record). */
const pageName = (ctx: PageContext, formId: string | undefined): string | undefined =>
  (formId ? ctx.forms.get(formId)?.root.properties.designName : undefined);

/** Every section but the header, by id and kind. The id holds the caption unless the part's page is named; without a name, no id. */
function otherSections(ctx: PageContext): NonNullable<OpenPageOutput['otherSections']> {
  return buildAllSections(ctx)
    .filter(s => s.sectionId !== 'header')
    .map(({ sectionId, kind }) => (pageName(ctx, ctx.sections.get(sectionId)?.formId) || !sectionId.includes(':')
      ? { sectionId: sectionIdFor(ctx, sectionId, 'designName'), kind } : { kind }));
}

export interface OpenPageInput {
  pageId: string;
  bookmark?: string;
  tenantId?: string;
  /** Filters applied to the page's own list before anything is returned. */
  filters?: Array<{ column: string; value: string }>;
  /** Only these columns (a list) or fields (a card) of the header section are returned. */
  columns?: string[];
  /** Name space of field and column names in the returned sections: the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

export interface OpenPageOutput {
  pageContextId: string;
  /** PageType enum string from BC; see PageType in protocol/types.ts. */
  pageType: string;
  caption: string;
  /** True when the page opened as a modal (wizard, request page, confirmation). */
  isModal: boolean;
  /**
   * Every visible page section in canonical order: header, lines, subpages,
   * factboxes, requestPage. See `Section` in protocol/section-dto.ts. With `filters` or
   * `columns`: the header section only, the rest named in `otherSections`.
   */
  sections: Section[];
  /**
   * With `filters` or `columns`: the page's other sections, without their content. A FactBox
   * loads for the row BC had selected before the filter, so it can show an unrelated record.
   */
  otherSections?: Array<{ sectionId?: string; kind: Section['kind'] }>;
  /** Names in `columns` the header section does not have (see bc_read_data). */
  columnsNotFound?: string[];
  /**
   * Generation token for the page's current state. Increments each time an
   * event batch mutates the page (form tree or rows changed). Pass as
   * `expectedStateVersion` to bc_write_data / bc_execute_action to detect
   * and reject stale-state writes.
   */
  stateVersion: number;
  /** Dialogs that opened with the page (the page itself, when modal, is not one of them). */
  dialogsOpened: OpenedDialog[];
  /** AL `Message()` texts shown while the page opened, and an error BC raised although it opened (type Error). */
  messages: ShownMessage[];
}

export class OpenPageOperation {
  constructor(
    private readonly pageService: PageService,
    /** For `filters` / `columns`. */
    private readonly narrowing: { readData: ReadDataOperation; filters: FilterService; logger: Logger },
  ) {}

  async execute(input: OpenPageInput): Promise<Result<OpenPageOutput, BCError>> {
    const narrowed = input.filters !== undefined || input.columns !== undefined;
    const result = await this.pageService.openPage(input.pageId, {
      bookmark: input.bookmark,
      tenantId: input.tenantId,
    });
    if (!isOk(result)) return result;

    const ctx = result.value;
    if (ctx.pageType === 'CardPart') {
      const rootForm = ctx.forms.get(ctx.rootFormId);
      const captionedFields = rootForm
        ? treeFields(rootForm.root).filter((f) => f.properties.caption)
        : [];
      const cueCount = rootForm ? treeCues(rootForm.root).length : 0;
      if (captionedFields.length === 0 && cueCount === 0) {
        // The stub page was already opened on BC -- close it so it doesn't
        // leak. A close failure must not mask the CardPartStubError.
        try {
          await this.pageService.closePage(ctx.pageContextId, { discardChanges: true });
        } catch {
          // best-effort cleanup only
        }
        return err(new CardPartStubError(
          `Page ${input.pageId} is a CardPart and BC returned a placeholder shell. CardParts are server stubs unless reached through a host page (Role Center or another page that embeds them). Open the host page instead.`,
          {
            pageId: input.pageId,
            hostHint: 'Open the Role Center or host page that embeds this CardPart, then read the corresponding subpage section from its sections[] array.',
          },
        ));
      }
    }

    if (narrowed) return this.narrow(ctx, input);

    return ok({
      pageContextId: ctx.pageContextId,
      pageType: ctx.pageType,
      caption: ctx.caption || ctx.rootFormId,
      isModal: ctx.isModal,
      sections: buildAllSections(ctx, input.keyBy),
      stateVersion: ctx.generation,
      dialogsOpened: ctx.dialogsOpened,
      messages: ctx.messages,
    });
  }

  /**
   * The narrowed result: the header section as bc_read_data returns it with the same filters
   * and columns, without anything BC may have filled from another record or column:
   * - captions: BC builds page and part captions from the current record (CaptionManager,
   *   DataCaptionExpression), and ours date from before the filter, so the AL page name stands in,
   *   for the other sections too;
   * - cues and add-in calls, which `columns` cannot select.
   * Fails closed: when BC does not take a filter the page is closed and the error returned
   * alone, never the rows BC had loaded.
   */
  private async narrow(
    opened: OpenedPageContext,
    input: OpenPageInput,
  ): Promise<Result<OpenPageOutput, BCError>> {
    const { pageContextId } = opened;
    const { readData, filters, logger } = this.narrowing;
    // BC waits for an answer: filtering now would make the modal recovery close the dialog.
    if (opened.dialogsOpened.length > 0) return ok(this.withheld(opened, input.pageId, opened));
    // BC opens a page with the filters this session last left on it (#57). They would narrow the
    // result unasked, and adding one of them again to an Option or Boolean column reports nothing
    // that proves it (live BC Online 29.x: a second line, no refill), so start from none. Only with
    // a list in the header: HasFiltersApplied is also true for any page that is no List and has
    // exactly one row (LogicalForm.HasFiltersApplied), so for a card.
    const list = resolveSection(opened);
    const inherited = !('error' in list) && !!list.repeater && list.form.root.properties.hasFiltersApplied === true;
    const read = await readData.execute({
      pageContextId, clearFilters: input.filters !== undefined && inherited, filters: input.filters, columns: input.columns, keyBy: input.keyBy, includeActions: true, requireFilterRefill: true,
    });
    const ctx = this.pageService.getPageContext(pageContextId);
    if (!isOk(read) || !ctx) {
      // The read error is what matters; the cleanup is best effort. Clear first: BC keeps a filter
      // active at close for the next open of the page (#57). The caller gets no id for this page,
      // so a dialog on close is answered, not left behind.
      try {
        if (filters.hasFilters(pageContextId)) {
          const cleared = await filters.clearFilters(pageContextId);
          if (!isOk(cleared)) logger.warn(`Page ${input.pageId}: clearing its filters failed, so its next open may start filtered: ${cleared.error.message}`);
        }
        const closed = await this.pageService.closePage(pageContextId, { discardChanges: true });
        if (!isOk(closed)) logger.warn(`Page ${input.pageId}: closing it after a failed filter failed: ${closed.error.message}`);
      } catch (e) {
        logger.warn(`Page ${input.pageId}: cleanup after a failed filter failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        filters.forget(pageContextId);
      }
      return isOk(read) ? err(new ProtocolError(`Page ${input.pageId} closed while it was being filtered.`)) : read;
    }
    const { section, stateVersion, columnsNotFound } = read.value;
    const answers = { dialogsOpened: read.value.dialogsOpened ?? [], messages: [...opened.messages, ...(read.value.messages ?? [])] };
    // A dialog stopped the filters that were still to come.
    if (answers.dialogsOpened.length > 0) return ok(this.withheld(ctx, input.pageId, answers));
    const name = pageName(ctx, ctx.rootFormId) ?? `Page ${input.pageId}`;
    const { cues: _cues, addIns: _addIns, ...header } = section;
    return ok({
      pageContextId,
      pageType: ctx.pageType,
      caption: name,
      isModal: ctx.isModal,
      sections: [{ ...header, caption: name }],
      otherSections: otherSections(ctx),
      ...(columnsNotFound ? { columnsNotFound } : {}),
      stateVersion,
      ...answers,
    });
  }

  /** The page without any rows or fields, when a dialog has to be answered before it can be narrowed. */
  private withheld(ctx: PageContext, pageId: string, { dialogsOpened, messages }: Answers): OpenPageOutput {
    return {
      pageContextId: ctx.pageContextId,
      pageType: ctx.pageType,
      caption: pageName(ctx, ctx.rootFormId) ?? `Page ${pageId}`,
      isModal: ctx.isModal,
      sections: [],
      otherSections: otherSections(ctx),
      stateVersion: ctx.generation,
      dialogsOpened,
      messages,
    };
  }
}
