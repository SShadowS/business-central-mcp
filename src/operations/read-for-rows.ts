import { err, isErr, ok, type Result } from '../core/result.js';
import { InputValidationError, InvalidBookmarkError, PageContextNotFoundError, SectionNotFoundError, type BCError } from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { NavigationService } from '../services/navigation-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { allMessages, awaitsAnswer, collectAnswers, type OpenedDialog, type ShownMessage } from '../protocol/mutation-result.js';
import { sameRecord } from '../protocol/record-bookmark.js';
import { resolveSection, resolveSectionId } from '../protocol/section-resolver.js';
import type { ReadDataInput, ReadDataOperation, ReadDataOutput } from './read-data.js';

export interface ReadForRowsInput extends Omit<ReadDataInput, 'clearFilters' | 'filters' | 'sort' | 'requireFilterRefill'> {
  /** Rows of the page's own list; each becomes the current row before the section is read. */
  forRows: string[];
}

/** The section as it is for one row of the page's list. */
export interface RowResult extends Pick<ReadDataOutput, 'section' | 'columnsNotFound' | 'messages' | 'validationWarnings'> {
  bookmark: string;
}

export interface ReadForRowsOutput {
  /** One per row, in the order asked; only the rows before `stopped` when it is set. */
  results: RowResult[];
  /**
   * The row the call stopped at. It is not in `results`, and the rows after it were not selected.
   * `error` is absent when BC asked something: see `dialogsOpened`.
   */
  stopped?: { bookmark: string; error?: string; pageClosed?: true };
  /** The page's stateVersion after the call (the last one it had, when the page closed). */
  stateVersion: number;
  /** AL `Message()` texts of the row in `stopped`; those of the other rows are in `results`. */
  messages?: ShownMessage[];
  dialogsOpened?: OpenedDialog[];
}

/** bc_read_data { forRows }: read a FactBox or other part of a list page for several of its rows (#122). */
export class ReadForRowsOperation {
  constructor(
    private readonly readData: ReadDataOperation,
    private readonly navigation: NavigationService,
    private readonly session: Pick<BCSession, 'isAlive'>,
    private readonly repo: PageContextRepository,
  ) {}

  async execute(input: ReadForRowsInput): Promise<Result<ReadForRowsOutput, BCError>> {
    const { forRows, ...read } = input;
    const page = this.repo.get(input.pageContextId);
    if (!page) return err(new PageContextNotFoundError(input.pageContextId));

    // Everything that can be refused is refused here, before the first row is selected.
    const sectionId = resolveSectionId(page, input.section, input.keyBy);
    if (isErr(sectionId)) return sectionId;
    const part = resolveSection(page, sectionId.value);
    if ('error' in part) return err(new SectionNotFoundError(part.error, part.availableSections));
    const list = resolveSection(page, 'header');
    if ('error' in list) return err(new SectionNotFoundError(list.error, list.availableSections));
    if (part.form.formId === page.rootFormId || !list.repeater) {
      return err(new InputValidationError([{
        path: 'forRows',
        message: `forRows reads a FactBox or another part of a page with a list, for rows of that list. ${list.repeater ? `Section '${part.section.sectionId}' is the page itself: name the part in section` : 'This page has no list'}. Nothing was sent.`,
      }]));
    }
    const unknown = forRows.find(b => !list.rows.some(r => r.bookmark === b));
    if (unknown !== undefined) return err(new InvalidBookmarkError(unknown, { pageContextId: input.pageContextId }, false));

    const results: RowResult[] = [];
    let stateVersion = page.generation;
    const stop = (bookmark: string, why: { error?: string }, said: { messages?: ShownMessage[]; dialogsOpened?: OpenedDialog[] } = {}) => {
      const now = this.repo.get(input.pageContextId);
      return ok({
        results,
        stopped: { bookmark, ...why, ...(now ? {} : { pageClosed: true as const }) },
        stateVersion: now?.generation ?? stateVersion,
        ...(said.messages?.length ? { messages: said.messages } : {}),
        ...(said.dialogsOpened?.length ? { dialogsOpened: said.dialogsOpened } : {}),
      });
    };
    // A lost session is the caller's to know, and with no row read there is nothing to keep.
    const failed = (bookmark: string, error: BCError) =>
      results.length === 0 || !this.session.isAlive ? err(error) : stop(bookmark, { error: error.message });

    for (const bookmark of forRows) {
      const selected = await this.navigation.selectRows(input.pageContextId, [bookmark]);
      if (isErr(selected)) return failed(bookmark, selected.error);
      const { events } = selected.value;
      if (awaitsAnswer(events)) return stop(bookmark, {}, await collectAnswers(this.repo, input.pageContextId, events));

      const row = await this.readData.execute(read);
      if (isErr(row)) return failed(bookmark, row.error);
      const { section, columnsNotFound, messages: readMessages, validationWarnings, dialogsOpened } = row.value;
      const messages = [...allMessages(events), ...(readMessages ?? [])];
      if (dialogsOpened) return stop(bookmark, {}, { messages, dialogsOpened });

      // Another call can move the current row before the part is read (live BC Online 29.2, two
      // calls at once). The part then belongs to that row and must not be returned as this one's.
      const current = this.currentRow(input.pageContextId);
      if (current !== undefined && !sameRecord(current, bookmark)) {
        return stop(bookmark, { error: `BC's current row is "${current}", not this one, so the section was not returned for it. Another call on this page probably moved it: call again for the rows still missing.` }, { messages });
      }

      stateVersion = row.value.stateVersion;
      results.push({
        bookmark,
        section,
        ...(columnsNotFound ? { columnsNotFound } : {}),
        ...(messages.length > 0 ? { messages } : {}),
        ...(validationWarnings ? { validationWarnings } : {}),
      });
    }
    return ok({ results, stateVersion });
  }

  /** The list's current row as BC last named it; undefined when it never did. */
  private currentRow(pageContextId: string): string | undefined {
    const page = this.repo.get(pageContextId);
    const list = page && resolveSection(page, 'header');
    return list && !('error' in list) ? list.repeater?.properties.bookmark : undefined;
  }
}
