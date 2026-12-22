import { err, isErr, ok, type Result } from '../core/result.js';
import { InputValidationError, type BCError } from '../core/errors.js';
import type { NavigationService } from '../services/navigation-service.js';
import { buildAllSections, type Section } from '../protocol/section-dto.js';
import { collectAnswers, type OpenedDialog, type OpenedPage, type ShownMessage } from '../protocol/mutation-result.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { KeyBy } from '../protocol/form-views.js';

export interface NavigateInput {
  pageContextId: string;
  bookmark: string;
  action?: 'drill_down' | 'select';
  section?: string;
  /** Name space of field and column names in the opened page's sections (drill_down): the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

export interface NavigateOutput {
  /** drill_down: the page it opened (same shape as bc_execute_action's openedPages). */
  openedPages?: OpenedPage[];
  /** drill_down: the opened page's sections. */
  sections?: Section[];
  /** drill_down: the opened page's stateVersion (for expectedStateVersion). */
  stateVersion?: number;
  /** select: the row that is now current. */
  selectedBookmark?: string;
  changedSections: string[];
  /** Dialogs BC opened instead of, or with, the page. */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /** AL `Message()` texts, and an error BC raised although the page opened (type Error). */
  messages: ShownMessage[];
}

export class NavigateOperation {
  constructor(
    private readonly navigationService: NavigationService,
    private readonly repo: PageContextRepository,
  ) {}

  async execute(input: NavigateInput): Promise<Result<NavigateOutput, BCError>> {
    // The schema no longer advertises 'lookup'/'field', but the REST path casts
    // raw bodies without validation — reject the removed surface explicitly
    // rather than silently falling through to a plain row select.
    if ((input.action as string) === 'lookup') {
      return err(new InputValidationError([{ path: 'action', message: 'navigate action "lookup" is not supported. Use the bc_lookup tool to enumerate lookup candidates for a field.' }]));
    }

    if (input.action === 'drill_down') {
      const result = await this.navigationService.drillDown(input.pageContextId, input.bookmark, input.section, input.keyBy);
      if (isErr(result)) return result;
      const { targetPageContext: target, events } = result.value;
      const answers = await collectAnswers(this.repo, target?.pageContextId ?? input.pageContextId, events);
      return ok({
        openedPages: target ? [{ pageContextId: target.pageContextId, caption: target.caption, pageType: target.pageType }] : [],
        ...(target ? { sections: buildAllSections(target, input.keyBy), stateVersion: target.generation } : {}),
        changedSections: [],
        ...answers,
        requiresDialogResponse: answers.dialogsOpened.length > 0,
      });
    }

    // Select only moves the cursor: say which row is current, not the whole section again
    // (re-read with bc_read_data when the row's data is needed).
    const result = await this.navigationService.selectRow(input.pageContextId, input.bookmark, input.section, input.keyBy);
    if (isErr(result)) return result;
    const answers = await collectAnswers(this.repo, input.pageContextId, result.value.events);
    return ok({
      selectedBookmark: input.bookmark,
      changedSections: [],
      ...answers,
      requiresDialogResponse: answers.dialogsOpened.length > 0,
    });
  }
}
