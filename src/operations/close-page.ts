import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, type BCError } from '../core/errors.js';
import type { PageService } from '../services/page-service.js';
import type { FilterService } from '../services/filter-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { allMessages, closedPagesIn, pageRoots, registerDialogs, type OpenedDialog, type ShownMessage } from '../protocol/mutation-result.js';

export interface ClosePageInput {
  pageContextId: string;
}

export interface ClosePageOutput {
  /**
   * True when the page is closed. False when a dialog (e.g. "discard these changes?" after a
   * rejected value) blocked the close, or the page's AL refused it (`messages` has the error):
   * the page stays open.
   */
  closed: boolean;
  /** Other pages and dialogs that closed in the same call (e.g. a dialog the page had open): their pageContextIds no longer work. */
  closedPages: string[];
  /** A save/discard dialog blocking the close, with its own pageContextId for bc_respond_dialog. */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /** What the page's close triggers said: AL `Message()` texts and errors. */
  messages: ShownMessage[];
  /**
   * True when no dialog blocked the close: CloseForm on an already-closed form
   * is a server-side no-op (verified live, cronus29). False while a
   * save/discard dialog is pending.
   */
  replaySafe: boolean;
}

export class ClosePageOperation {
  constructor(
    private readonly pageService: PageService,
    private readonly repo: PageContextRepository,
    private readonly filterService?: FilterService,
  ) {}

  async execute(input: ClosePageInput): Promise<Result<ClosePageOutput, BCError>> {
    // A dialog bc_execute_action opened is answered, not closed: CloseForm on a modal sets an
    // unset DialogResult from its exit actions, which can be OK (decompiled
    // NavFormCloseHandler.ExecuteCloseCore / FindExitActionFormResult).
    const ctx = this.repo.get(input.pageContextId);
    if (ctx?.ownerPageContextId) {
      return err(new InputValidationError([{
        path: 'pageContextId',
        message: `${input.pageContextId} is a dialog, not a page: answer it with bc_respond_dialog (dialogFormId ${ctx.rootFormId}, e.g. response "cancel").`,
      }]));
    }

    // BC keeps a filter that is active when the page closes for the rest of the session and
    // applies it when the page opens again (#57), so clear the filters this session added.
    // Best effort: a failed clear must not keep the page open.
    if (this.filterService?.hasFilters(input.pageContextId)) {
      await this.filterService.clearFilters(input.pageContextId);
    }

    // The page itself is reported by `closed`, so closedPages holds only the other ones.
    const before = pageRoots(this.repo);
    before.delete(input.pageContextId);
    const result = await this.pageService.closePage(input.pageContextId);
    if (isErr(result)) return result;
    // A blocking dialog keeps the page context (PageService.closePage); a removed one means
    // every dialog was already answered, so there is nothing left to register.
    const dialogsOpened = this.repo.get(input.pageContextId)
      ? await registerDialogs(this.repo, input.pageContextId, result.value.events)
      : [];
    const closed = this.repo.get(input.pageContextId) === undefined;
    return ok({
      closed,
      closedPages: closedPagesIn(this.repo, before, result.value.events),
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      messages: allMessages(result.value.events),
      replaySafe: closed && dialogsOpened.length === 0,
    });
  }
}
