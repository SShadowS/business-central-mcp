import { v4 as uuid } from 'uuid';
import { ok, err, isOk, type Result } from '../core/result.js';
import { InputValidationError, ProtocolError, PageNotFoundError, RecordNotFoundError, PageContextNotFoundError, type BCError } from '../core/errors.js';
import { raisedError } from '../protocol/error-classifier.js';
import { awaitsAnswer, collectAnswers, collectMessages, type Answers } from '../protocol/mutation-result.js';
import { sameRecord } from '../protocol/record-bookmark.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type {
  BCEvent, OpenFormInteraction, CloseFormInteraction, InvokeActionInteraction,
} from '../protocol/types.js';
import { SystemAction } from '../protocol/types.js';
import type { Logger } from '../core/logger.js';
import type { SectionKind } from '../protocol/section-resolver.js';
import { repeaters as treeRepeaters } from '../protocol/form-views.js';
import { ChildFormHydrationStrategy, DEFAULT_AUTO_LOAD_SECTIONS } from './strategies/child-form-hydration.js';

export interface ClosePageResult {
  events: BCEvent[];
}

/** A page just opened, with the AL `Message()` texts its opening showed (OnOpenPage). */
export interface OpenedPageContext extends PageContext, Answers {}

// DEFAULT_AUTO_LOAD_SECTIONS now lives with the ChildFormHydrationStrategy;
// re-exported here for existing importers.
export { DEFAULT_AUTO_LOAD_SECTIONS };

/** BC's own range for a page id ("Parameter id must be a valid number between 1 and 2147483647"). */
const isPageIdInRange = (pageId: string): boolean => /^\d+$/.test(pageId) && Number(pageId) >= 1 && Number(pageId) <= 2147483647;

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

  async openPage(pageId: string, options?: { bookmark?: string; tenantId?: string }): Promise<Result<OpenedPageContext, BCError>> {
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
      // Text that is no bookmark at all (live BC Online 29.x; BC 28 answers with an error dialog,
      // below). BC wraps every FormActivatorException in this one (decompiled 28.0
      // NavPropertyBagInvokedActionBase), a page id out of range included, so that is left to BC's
      // own message, and BC's text is kept here.
      if (options?.bookmark && isPageIdInRange(pageId) && m.includes('ExtendedUriFormatException')) {
        return err(new InputValidationError([{ path: 'bookmark', message: `BC could not open page ${pageId} with the bookmark '${options.bookmark}', most likely because it is no bookmark. Take one from a row bc_open_page or bc_read_data returned, or URL-decode the one from a Business Central link. BC says: ${m}` }]));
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

    // An error dialog instead of the page: the page did not open. OnOpenPage raised an error, or
    // BC could not open the bookmark (live cronus28, #105). Only the dialog itself is classified:
    // a wizard may open with validation errors on its fields. Closed here, since nothing names it
    // to the caller; if that fails, BCSession's modal reconcile closes it on the next call.
    const openError = dialogOpened && raisedError([dialogOpened]);
    if (openError) {
      this.repo.applyEvents(events.filter(e => e !== dialogOpened));
      const closed = await this.session.invoke({ type: 'CloseForm', formId: dialogOpened.formId }, (event) => event.type === 'InvokeCompleted');
      if (isOk(closed)) this.repo.applyEvents(closed.value);
      else this.logger.warn(`Page ${pageId}: closing its error dialog failed: ${closed.error.message}`);
      return err(openError);
    }
    const root = formCreated ?? dialogOpened;

    if (!root) {
      this.logger.warn(`No FormCreated/DialogOpened event for page ${pageId}. Events: ${events.map(e => e.type).join(', ')}`);
      return err(new ProtocolError(`Page ${pageId} did not return a form root. Events: ${events.map(e => e.type).join(', ')}`));
    }

    const formId = root.formId;
    const isModal = root.type === 'DialogOpened';

    // Create page context and apply all events. The repo recognises a
    // DialogOpened whose formId equals rootFormId and treats it as the root
    // layout (see applyRootControlTree).
    this.repo.create(pageContextId, formId, { isModal });
    this.repo.applyToPage(pageContextId, events);

    // A bookmark of a record that is not there opens the next record, or the last one, with a
    // message and no error (live BC 29.0). The caller would then write to the wrong record.
    const landedOn = (): string | undefined => this.repo.get(pageContextId)?.forms.get(formId)?.root.properties.bookmark;
    const refuseOtherRecord = async (): Promise<RecordNotFoundError | undefined> => {
      const landed = landedOn();
      if (!options?.bookmark || landed === undefined || sameRecord(landed, options.bookmark)) return undefined;
      const closed = await this.closePage(pageContextId, { discardChanges: true });
      if (isOk(closed)) this.repo.applyEvents(closed.value.events);
      else this.logger.warn(`Page ${pageId}: closing it on the wrong record failed: ${closed.error.message}`);
      return new RecordNotFoundError(pageId, options.bookmark, collectMessages(events).map(m => m.text).join('\n') || undefined);
    };
    const namedAtOnce = landedOn() !== undefined;
    const otherRecord = await refuseOtherRecord();
    if (otherRecord) return err(otherRecord);

    // Discover child forms embedded in the root form's control tree (fhc -> lf
    // nodes) and load their lines/factbox data. Shared with the drill-down and
    // action-opened-page paths so those targets get their lines section too.
    // Not while BC waits for an answer: another request would make the modal reconcile close the dialog.
    const beside = events.filter(e => e !== dialogOpened);
    if (!awaitsAnswer(beside)) await this.childFormHydration.hydrate(pageContextId, events);
    // A null Bookmark is left out of the reply and reported later (LogicalFormSerializer,
    // LogicalFormObserver), so it can come with the parts. Checked again only then, and only on a
    // page without a list of its own: loading a list's FactBoxes selects a row, which moves the
    // form's bookmark (live BC Online 29: pages 10 and 5201 opened on any row but the first).
    const rootTree = this.repo.get(pageContextId)?.forms.get(formId)?.root;
    if (!namedAtOnce && rootTree && treeRepeaters(rootTree).size === 0) {
      const landedLater = await refuseOtherRecord();
      if (landedLater) return err(landedLater);
    }
    const answers = await collectAnswers(this.repo, pageContextId, beside);

    const finalState = this.repo.get(pageContextId);
    if (!finalState) {
      return err(new ProtocolError(`Failed to create page context for page ${pageId}`));
    }

    this.logger.info(`Page opened: ${pageId} (${pageContextId}, formId: ${formId})`);
    return ok({ ...finalState, ...answers });
  }

  async closePage(pageContextId: string, options?: { discardChanges?: boolean }): Promise<Result<ClosePageResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const allEvents: BCEvent[] = [];
    let closeRefused = false;
    let closeError: ProtocolError | undefined;
    // False when the form is still open as far as we know: it then stays in openFormIds, or
    // bc_respond_dialog would refuse to answer a dialog BC still shows. FormNotFoundException: BC
    // already closed the form (InteractionParameterHelper.GetLogicalControl). Any other failure
    // means the close did not happen: report it, never closed:true.
    const gone = (result: Result<unknown, ProtocolError>): boolean => {
      if (isOk(result) || result.error.message.includes('FormNotFoundException')) return true;
      closeError ??= result.error;
      return false;
    };
    try {
      // BC closes the lookups it hides for reuse with the page (LookupCachePattern), but not one
      // still on the screen (left open under a dialog), so cancel that one first.
      for (const { formId, hidden } of this.repo.lookupFormsOf(pageContextId)) {
        if (hidden) continue;
        const cancelled = await this.session.invoke(
          { type: 'InvokeAction', formId, controlPath: 'server:', systemAction: SystemAction.LookupCancel },
          (event) => event.type === 'InvokeCompleted',
        );
        if (isOk(cancelled)) allEvents.push(...cancelled.value);
      }
      for (const formId of ctx.ownedFormIds) {
        const closeInteraction: CloseFormInteraction = { type: 'CloseForm', formId };
        const result = await this.session.invoke(closeInteraction, (event) => event.type === 'InvokeCompleted');
        let closed = gone(result);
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
                if (gone(dismissResult)) this.session.removeOpenForm(event.formId);
                else closed = false; // the dialog still blocks the close
              }
            }
          } else if (result.value.some(e => e.type === 'DialogOpened' && e.formId)) {
            closeRefused = true;
            break;
          }
          // An error in OnQueryClosePage: BC answers with its text as a message, no dialog, and no
          // close (live cronus28, fixture page 50977). Every real close reports the form closed.
          if (formId === ctx.rootFormId && result.value.some(e => e.type === 'MessageToShow')
            && !result.value.some(e => e.type === 'FormClosed' && e.formId === formId)) {
            closeRefused = true;
            break;
          }
        }
        if (closed) this.session.removeOpenForm(formId);
      }
    } finally {
      // Remove the page context unless a save-changes dialog is now awaiting the
      // caller's response (keep it so bc_respond_dialog can target the dialog).
      // On a throw, closeRefused stays false so a context dangling on a dead
      // form is still cleaned up (avoids stale-context errors on later calls).
      if (!closeRefused) {
        for (const { formId } of this.repo.lookupFormsOf(pageContextId)) this.session.removeOpenForm(formId);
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
