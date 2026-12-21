import { v4 as uuid } from 'uuid';
import { ok, err, isOk, type Result } from '../core/result.js';
import { ProtocolError, InputValidationError, type BCError, PageNotFoundError, PageContextNotFoundError } from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type {
  BCEvent, OpenFormInteraction, CloseFormInteraction, InvokeActionInteraction,
} from '../protocol/types.js';
import { classifyBusinessError, errorDialogOf } from '../protocol/error-classifier.js';
import type { Logger } from '../core/logger.js';
import type { SectionKind } from '../protocol/section-resolver.js';
import { ChildFormHydrationStrategy, DEFAULT_AUTO_LOAD_SECTIONS } from './strategies/child-form-hydration.js';

export interface ClosePageResult {
  events: BCEvent[];
}

// DEFAULT_AUTO_LOAD_SECTIONS now lives with the ChildFormHydrationStrategy;
// re-exported here for existing importers.
export { DEFAULT_AUTO_LOAD_SECTIONS };

export class PageService {
  private readonly autoLoadSections: readonly SectionKind[];
  private readonly childFormHydration: ChildFormHydrationStrategy;

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
    options?: { autoLoadSections?: readonly SectionKind[] },
  ) {
    this.autoLoadSections = options?.autoLoadSections ?? DEFAULT_AUTO_LOAD_SECTIONS;
    this.childFormHydration = new ChildFormHydrationStrategy(session, repo, logger, this.autoLoadSections);
  }

  async openPage(pageId: string, options?: { bookmark?: string; tenantId?: string; onEvents?: (events: BCEvent[]) => void }): Promise<Result<PageContext, BCError>> {
    const tenantId = options?.tenantId ?? this.session.boundTenantId;
    let query = `page=${pageId}&tenant=${tenantId}`;
    if (options?.bookmark) {
      query += `&bookmark=${encodeURIComponent(options.bookmark)}`;
    }

    const interaction: OpenFormInteraction = {
      type: 'OpenForm',
      query,
      controlPath: 'server:c[0]',
    };

    const result = await this.session.invoke(
      interaction,
      (event) => event.type === 'InvokeCompleted',
    );

    if (!isOk(result)) {
      // A missing page: NavPageBuildErrorException "The metadata object Page N was not found"
      // (live cronus29, page 999999). Other build errors pass through as they are.
      const m = result.error.message;
      if (m.includes('NavPageBuildErrorException') && /was not found/i.test(m)) {
        return err(new PageNotFoundError(pageId));
      }
      // Text that is no bookmark at all (live BC Online 29.x); BC's own message says nothing.
      if (options?.bookmark && m.includes('ExtendedUriFormatException')) {
        return err(new InputValidationError([{ path: 'bookmark', message: `BC cannot read '${options.bookmark}' as a bookmark, so no page was opened. Take a bookmark from a row bc_open_page or bc_read_data returned, or URL-decode the one from a Business Central link` }]));
      }
      return result;
    }

    const events = result.value;
    const pageContextId = `session:page:${pageId}:${uuid().substring(0, 8)}`;

    // Resolve the page root: prefer FormCreated (regular page). Fall back to
    // DialogOpened for modal-rooted pages — wizards (NavigatePage), request
    // pages (StandardDialog), confirmation prompts. The ownerless DialogOpened
    // arrives in the same OpenForm response and IS the page.
    const formCreated = events.find((e): e is BCEvent & { type: 'FormCreated' } => e.type === 'FormCreated' && !e.parentFormId);
    const dialogOpened = !formCreated
      ? events.find((e): e is BCEvent & { type: 'DialogOpened' } => e.type === 'DialogOpened')
      : undefined;
    const root = formCreated ?? dialogOpened;

    if (!root) {
      const messageError = classifyBusinessError(events.filter(e => e.type === 'MessageToShow'));
      if (messageError) return err(messageError);
      this.logger.warn(`No FormCreated/DialogOpened event for page ${pageId}. Events: ${events.map(e => e.type).join(', ')}`);
      return err(new ProtocolError(`Page ${pageId} did not return a form root. Events: ${events.map(e => e.type).join(', ')}`));
    }

    // An error raised while the page opens (OnOpenPage, #105) comes as an ownerless error dialog,
    // instead of the page or beside it. It is never the page. Close it, or it blocks the
    // session's next call; one that does not close stays tracked, and reconcileModalStack gets it.
    const errorDialogs = events.flatMap(e => {
      const error = e.type === 'DialogOpened' ? errorDialogOf(e) : null;
      return error && e.type === 'DialogOpened' ? [{ formId: e.formId, error }] : [];
    });
    const closeEvents: BCEvent[] = [];
    for (const { formId: dialogId } of [...errorDialogs].reverse()) {
      const closed = await this.session.invoke(
        { type: 'CloseForm', formId: dialogId } satisfies CloseFormInteraction,
        (event) => event.type === 'InvokeCompleted',
      );
      if (isOk(closed)) closeEvents.push(...closed.value);
      else this.logger.warn(`Error dialog of page ${pageId} did not close: ${closed.error.message}`);
    }
    // No page: BC's error is the answer. With a page, the caller gets it through onEvents.
    if (!formCreated && errorDialogs[0]) return err(errorDialogs[0].error);
    options?.onEvents?.(events);

    const formId = root.formId;
    const isModal = root.type === 'DialogOpened';

    // Create page context and apply all events. The repo recognises a
    // DialogOpened whose formId equals rootFormId and treats it as the root
    // layout (see applyRootControlTree).
    this.repo.create(pageContextId, formId, { isModal });
    this.repo.applyToPage(pageContextId, [...events.filter(e => e.type !== 'DialogOpened' || !errorDialogs.some(d => d.formId === e.formId)), ...closeEvents]);

    // Discover child forms embedded in the root form's control tree (fhc -> lf
    // nodes) and load their lines/factbox data. Shared with the drill-down and
    // action-opened-page paths so those targets get their lines section too.
    await this.childFormHydration.hydrate(pageContextId, events);

    const finalState = this.repo.get(pageContextId);
    if (!finalState) {
      return err(new ProtocolError(`Failed to create page context for page ${pageId}`));
    }

    this.logger.info(`Page opened: ${pageId} (${pageContextId}, formId: ${formId})`);
    return ok(finalState);
  }

  async closePage(pageContextId: string, options?: { discardChanges?: boolean }): Promise<Result<ClosePageResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const allEvents: BCEvent[] = [];
    let blockingDialog = false;
    let closeError: ProtocolError | undefined;
    try {
      for (const formId of ctx.ownedFormIds) {
        const closeInteraction: CloseFormInteraction = { type: 'CloseForm', formId };
        const result = await this.session.invoke(closeInteraction, (event) => event.type === 'InvokeCompleted');
        // FormNotFoundException: BC already closed the form (InteractionParameterHelper.GetLogicalControl).
        // Any other failure means the close did not happen as far as we know: report it, never closed:true.
        if (!isOk(result) && !result.error.message.includes('FormNotFoundException')) closeError ??= result.error;
        if (isOk(result)) {
          allEvents.push(...result.value);

          // Handle "save changes?" dialogs triggered by CloseForm.
          // When discardChanges is true, auto-dismiss with "no" to complete the close.
          // Otherwise, the dialog blocks the close — stop and keep the page
          // context so the caller can answer it via bc_respond_dialog (removing
          // the context here would strand the modal with no pcId to target).
          if (options?.discardChanges) {
            for (const event of result.value) {
              if (event.type === 'DialogOpened' && event.formId) {
                this.logger.info(`Close triggered dialog (formId=${event.formId}), dismissing with "no"`);
                const dismissResult = await this.session.invoke(
                  { type: 'InvokeAction', formId: event.formId, controlPath: 'server:', systemAction: 390 } as InvokeActionInteraction, // No=390
                  (e) => e.type === 'InvokeCompleted',
                );
                if (isOk(dismissResult)) {
                  allEvents.push(...dismissResult.value);
                }
                this.session.removeOpenForm(event.formId);
              }
            }
          } else if (result.value.some(e => e.type === 'DialogOpened' && e.formId)) {
            blockingDialog = true;
            break;
          }
        }
        this.session.removeOpenForm(formId);
      }
    } finally {
      // Remove the page context unless a save-changes dialog is now awaiting the
      // caller's response (keep it so bc_respond_dialog can target the dialog).
      // On a throw, blockingDialog stays false so a context dangling on a dead
      // form is still cleaned up (avoids stale-context errors on later calls).
      if (!blockingDialog) {
        this.repo.remove(pageContextId);
        this.logger.info(`Page closed: ${pageContextId}`);
      } else {
        this.logger.info(`Page ${pageContextId} kept open: close raised a save-changes dialog awaiting response`);
      }
    }
    if (closeError) return err(closeError);
    return ok({ events: allEvents });
  }

  getPageContext(pageContextId: string): PageContext | undefined {
    return this.repo.get(pageContextId);
  }
}
