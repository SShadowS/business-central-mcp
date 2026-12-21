import { isOk, ok, err, type Result } from '../core/result.js';
import { CardPartStubError, ProtocolError, type BCError } from '../core/errors.js';
import type { ReadDataOperation } from './read-data.js';
import type { ClosePageOperation } from './close-page.js';
import { collectMessages, type ShownMessage } from '../protocol/mutation-result.js';
import type { PageService } from '../services/page-service.js';
import { buildAllSections, type Section } from '../protocol/section-dto.js';
import { fields as treeFields, cues as treeCues, type KeyBy } from '../protocol/form-views.js';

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
  otherSections?: Array<Pick<Section, 'sectionId' | 'kind' | 'caption'>>;
  /** Names in `columns` the header section does not have (see bc_read_data). */
  columnsNotFound?: string[];
  /** AL Message() texts raised while the page opened (OnOpenPage); empty when none. */
  messages: ShownMessage[];
  /**
   * Generation token for the page's current state. Increments each time an
   * event batch mutates the page (form tree or rows changed). Pass as
   * `expectedStateVersion` to bc_write_data / bc_execute_action to detect
   * and reject stale-state writes.
   */
  stateVersion: number;
}

export class OpenPageOperation {
  constructor(
    private readonly pageService: PageService,
    /** Needed for `filters` / `columns`; without it a call that passes them is refused. */
    private readonly narrowing?: { readData: ReadDataOperation; closePage: ClosePageOperation },
  ) {}

  async execute(input: OpenPageInput): Promise<Result<OpenPageOutput, BCError>> {
    const narrowed = input.filters !== undefined || input.columns !== undefined;
    if (narrowed && !this.narrowing) return err(new ProtocolError('filters and columns are not available here. Nothing was opened.'));

    let messages: ShownMessage[] = [];
    const result = await this.pageService.openPage(input.pageId, {
      bookmark: input.bookmark,
      tenantId: input.tenantId,
      onEvents: (events) => { messages = collectMessages(events); },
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

    if (narrowed) return this.narrow(ctx.pageContextId, input, messages, this.narrowing!);

    return ok({
      pageContextId: ctx.pageContextId,
      pageType: ctx.pageType,
      caption: ctx.caption || ctx.rootFormId,
      isModal: ctx.isModal,
      sections: buildAllSections(ctx, input.keyBy),
      messages,
      stateVersion: ctx.generation,
    });
  }

  /**
   * The narrowed result: the header section as bc_read_data returns it with the same filters
   * and columns. Fails closed: when BC does not take a filter the page is closed and the error
   * returned alone, never the rows BC had loaded.
   */
  private async narrow(
    pageContextId: string,
    input: OpenPageInput,
    messages: ShownMessage[],
    { readData, closePage }: { readData: ReadDataOperation; closePage: ClosePageOperation },
  ): Promise<Result<OpenPageOutput, ProtocolError>> {
    const read = await readData.execute({
      pageContextId, filters: input.filters, columns: input.columns, keyBy: input.keyBy, includeActions: true,
    });
    const ctx = this.pageService.getPageContext(pageContextId);
    if (!isOk(read) || !ctx) {
      // bc_close_page's path, which first clears the filters already applied: BC keeps a filter
      // active at close for the next open of the page (#57). The read error is what matters.
      try { await closePage.execute({ pageContextId }); } catch { /* best effort */ }
      return isOk(read) ? err(new ProtocolError(`Page ${input.pageId} closed while it was being filtered.`)) : read;
    }
    const { section, stateVersion, columnsNotFound } = read.value;
    return ok({
      pageContextId,
      pageType: ctx.pageType,
      caption: ctx.caption || ctx.rootFormId,
      isModal: ctx.isModal,
      sections: [section],
      otherSections: buildAllSections(ctx, input.keyBy)
        .filter(s => s.sectionId !== section.sectionId)
        .map(({ sectionId, kind, caption }) => ({ sectionId, kind, caption })),
      ...(columnsNotFound ? { columnsNotFound } : {}),
      messages,
      stateVersion,
    });
  }
}
