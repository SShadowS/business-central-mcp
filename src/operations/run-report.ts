import { v4 as uuid } from 'uuid';
import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, PageContextNotFoundError, type BCError } from '../core/errors.js';
import { raisedError } from '../protocol/error-classifier.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { allMessages, awaitsAnswer, detectDialogs, registerDialogs, type OpenedDialog, type ShownMessage } from '../protocol/mutation-result.js';
import type { Download, DownloadService } from '../services/download-service.js';
import type { ReportFilterService, ReportFilter, DataItemFilters } from '../services/report-filter-service.js';
import type { BCEvent } from '../protocol/types.js';

export interface RunReportInput {
  /** The report to open. Exactly one of this and `pageContextId`. */
  reportId?: string;
  /** A request page that is already open (from an earlier bc_run_report, or an action's dialogsOpened). */
  pageContextId?: string;
  format?: 'pdf' | 'excel' | 'word';
  /** Data item filters to set on the request page, in BC's filter syntax. An empty value removes a field's filter. */
  filters?: ReportFilter[];
  /** Remove every data item filter first, the saved "last used" ones included. */
  clearFilters?: boolean;
  /** List every field and FlowFilter each data item can be filtered on. */
  includeFilterFields?: boolean;
}

export interface RunReportOutput {
  success: boolean;
  /** Absent when the call named an open request page by pageContextId. */
  reportId?: number;
  /**
   * The dialogs the run opened, each with its own pageContextId. The request page (kind
   * "requestPage") comes first: fill it with bc_write_data, run or cancel it with bc_respond_dialog.
   */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /**
   * The request page's data items with their filters as they stand after this call: for a run
   * (format), the filters the report ran with. Absent when the request page has no data item filter.
   */
  dataItems?: DataItemFilters[];
  /**
   * The filters of this call that were NOT set, because BC opened a dialog first or the report has
   * no request page. Present only then, and `success` is false.
   */
  filtersNotSet?: ReportFilter[];
  /** What the call did not do, and why: filters not set, no file, a report that ran at once. */
  note?: string;
  /** AL `Message()` texts, and an error BC raised although the request page opened (type Error). */
  messages: ShownMessage[];
  /** Captured report output(s) when format was specified; empty otherwise. */
  downloads: Download[];
  externalUris: Array<{ uri: string; style: string }>;
  /** Always false: re-running runs the report (and any processing/posting it does) again. */
  replaySafe: false;
}

interface RequestPage {
  pageContextId: string;
  formId: string;
  /** Opened by this call: closed again when the call fails before the report ran. */
  own: boolean;
  dialogsOpened: OpenedDialog[];
  events: BCEvent[];
}

export class RunReportOperation {
  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly downloadService: DownloadService,
    private readonly reportFilters: ReportFilterService,
  ) {}

  async execute(input: RunReportInput): Promise<Result<RunReportOutput, BCError>> {
    if ((input.reportId === undefined) === (input.pageContextId === undefined)) {
      return err(new InputValidationError([{
        path: 'reportId', message: 'Pass exactly one of reportId (opens the report) and pageContextId (a request page that is already open). Nothing was sent.',
      }]));
    }
    // Number() rejects trailing garbage ("12abc" -> NaN) that parseInt would
    // silently truncate; Number.isInteger rejects NaN and fractions.
    const reportId = input.reportId === undefined ? undefined : Number(input.reportId);
    if (reportId !== undefined && !Number.isInteger(reportId)) {
      return err(new InputValidationError([{
        path: 'reportId', message: `Invalid reportId "${input.reportId}": must be a whole number, e.g. "6" for Trial Balance.`,
      }]));
    }
    const filters = input.filters ?? [];
    const changesFilters = filters.length > 0 || input.clearFilters === true;

    // The old one-request path: nothing to set, so the request page needs no page context.
    if (reportId !== undefined && input.format && !changesFilters && !input.includeFilterFields) {
      return this.download(reportId, input.format);
    }

    const opened = reportId !== undefined ? await this.open(reportId) : this.existing(input.pageContextId!);
    if (isErr(opened)) return opened;
    const page = opened.value;
    const events = page.events;
    if (!page.formId) return ok(this.withoutRequestPage(reportId, page, input));

    // Another dialog came with the request page (or a filter raised one): it is answered first.
    let waiting = awaitsAnswer(events.filter(e => !(e.type === 'DialogOpened' && e.formId === page.formId)));
    const unset: { filtersNotSet?: ReportFilter[]; note?: string } = {};
    let incomplete = false;
    if (changesFilters && waiting) {
      incomplete = true;
      unset.filtersNotSet = [...filters];
      unset.note = `BC opened a dialog together with the request page, so ${this.nothingSet(input)}. Answer the dialog (dialogsOpened), then call again with pageContextId and the filters.`;
    } else if (changesFilters) {
      const answers: BCEvent[] = [];
      const applied = await this.reportFilters.apply(page.pageContextId, filters, input.clearFilters === true, answers);
      events.push(...answers);
      if (applied.error) {
        if (!page.own && applied.set.length > 0) {
          applied.error.message += ` The filters before it in this call stay set on the request page: ${applied.set.map(f => `'${f.field}'`).join(', ')}.`;
        }
        return this.failed(page, applied.error);
      }
      page.dialogsOpened.push(...await registerDialogs(this.repo, page.pageContextId, answers));
      waiting = awaitsAnswer(answers);
      if (applied.notSet.length > 0 || applied.clearUnfinished) {
        incomplete = true;
        if (applied.notSet.length > 0) unset.filtersNotSet = applied.notSet;
        unset.note = [
          'BC opened a dialog while the filters were being set.',
          applied.clearUnfinished ? 'Not every filter was removed (clearFilters).' : '',
          applied.notSet.length > 0 ? `Not set: ${applied.notSet.map(f => `'${f.field}'`).join(', ')} (filtersNotSet).` : '',
          'dataItems shows the filters as they are now. Answer the dialog (dialogsOpened), then call again with pageContextId and the filters that are missing.',
        ].filter(Boolean).join(' ');
      }
    }
    const dataItems = this.reportFilters.describe(page.pageContextId, input.includeFilterFields === true);

    if (!input.format || waiting) {
      if (input.format) unset.note = `${unset.note ?? 'BC opened a dialog that waits for an answer.'} The report was not run.`;
      return ok({ ...this.output(reportId, page, { requiresDialogResponse: true, dataItems }), ...unset, ...(incomplete ? { success: false } : {}) });
    }

    const result = await this.session.runReportWithDownload(reportId, input.format, { requestPageFormId: page.formId });
    if (isErr(result)) return this.failed(page, result.error);
    events.push(...result.value.events);
    this.repo.applyToPage(page.pageContextId, result.value.events);
    this.repo.applyToOtherPages(result.value.events, page.pageContextId);
    // The run closed the request page; its page context goes with it.
    if (!this.session.openFormIds.has(page.formId)) this.repo.remove(page.pageContextId);
    if (this.askedBeforeFile(result.value.events)) {
      // BC asked something before it rendered: the file comes with the answer to that dialog.
      const open = result.value.events.filter(e => e.type !== 'DialogOpened' || this.session.openFormIds.has(e.formId));
      const asked = this.repo.get(page.pageContextId)
        ? await registerDialogs(this.repo, page.pageContextId, open)
        : await this.registerOwnerless(open);
      return ok({
        ...this.output(reportId, { ...page, dialogsOpened: asked }, { requiresDialogResponse: true, dataItems }),
        note: 'BC asked a question before it produced the file. Answer it with bc_respond_dialog: the file then comes in that result\'s downloads.',
      });
    }
    const captured = await this.downloadService.capture(result.value.events, { timeoutMs: 120_000 });
    return ok({
      ...this.output(reportId, { ...page, dialogsOpened: [] }, { requiresDialogResponse: false, dataItems }),
      downloads: captured.downloads,
      externalUris: captured.externalUris,
    });
  }

  /** The run ended on a dialog that is still open, with no file (see `BCSession.runReportWithDownload`). */
  private askedBeforeFile(events: BCEvent[]): boolean {
    return !events.some(e => e.type === 'FileDownloadReady')
      && events.some(e => e.type === 'DialogOpened' && this.session.openFormIds.has(e.formId));
  }

  private nothingSet(input: RunReportInput): string {
    return input.clearFilters ? 'no filter was set or removed' : 'no filter was set';
  }

  /**
   * The open brought no request page. With no dialog at all the report has run: BC runs a report
   * without a request page at once, so the answer is a result, not an error, which would release
   * the `operationId` and invite a retry that runs (and posts) it again. With another dialog first
   * (a Confirm in OnInitReport), nothing ran yet and the dialog is the answer.
   */
  private withoutRequestPage(reportId: number | undefined, page: RequestPage, input: RunReportInput): RunReportOutput {
    const filters = input.filters ?? [];
    const changesFilters = filters.length > 0 || input.clearFilters === true;
    const base = this.output(reportId, page, { requiresDialogResponse: false });
    const asked = page.dialogsOpened.length > 0;
    if (!changesFilters && !input.format) return base;
    const parts: string[] = [];
    if (asked) {
      parts.push('BC opened a dialog before the request page: answer it first (dialogsOpened).');
      if (changesFilters) parts.push(`${this.nothingSet(input)[0]!.toUpperCase()}${this.nothingSet(input).slice(1)}.`);
      if (input.format) parts.push('The report was not run by this call.');
      parts.push('If the request page follows, it comes in the answer to the dialog; pass its pageContextId to bc_run_report then.');
    } else {
      parts.push(`BC opened no request page for report ${reportId}, so the report has already run with this call. Do not repeat the call: it would run again.`);
      if (changesFilters) parts.push('It has no data item filters to set here, so it ran without the filters of this call.');
      if (input.format) parts.push(`It produced no ${input.format} file: the format is chosen on the request page.`);
    }
    return { ...base, success: false, ...(filters.length > 0 ? { filtersNotSet: [...filters] } : {}), note: parts.join(' ') };
  }

  /** A failed call: what it left open is closed (`abandon`), and the error says so. */
  private async failed(page: RequestPage, error: BCError): Promise<Result<RunReportOutput, BCError>> {
    await this.abandon(page);
    if (!this.session.openFormIds.has(page.formId)) {
      // A page the caller passed closes only when BC closes it: with the format dialog of a
      // format the report does not offer (live BC Online 29.2).
      error.message += page.own
        ? ' The request page this call opened was closed again.'
        : ' BC closed the request page with it, so the filters set on it are gone: open the report again.';
      this.repo.remove(page.pageContextId);
    }
    return err(error);
  }

  private output(reportId: number | undefined, page: RequestPage, rest: { requiresDialogResponse: boolean; dataItems?: DataItemFilters[] }): RunReportOutput {
    return {
      success: true,
      ...(reportId !== undefined ? { reportId } : {}),
      dialogsOpened: page.dialogsOpened,
      requiresDialogResponse: rest.requiresDialogResponse || page.dialogsOpened.length > 0,
      ...(rest.dataItems && rest.dataItems.length > 0 ? { dataItems: rest.dataItems } : {}),
      messages: allMessages(page.events),
      downloads: [],
      externalUris: [],
      replaySafe: false,
    };
  }

  /** Opens the report. The first dialog is its request page, registered as a page context of its own. */
  private async open(reportId: number): Promise<Result<RequestPage, BCError>> {
    const result = await this.session.runReport(reportId);
    if (isErr(result)) return result;

    const events = [...result.value];
    this.repo.applyToOtherPages(events);
    // An error in OnInitReport or OnOpenPage: no request page, the report did not run.
    const raised = awaitsAnswer(events) ? null : raisedError(events);
    if (raised) return err(raised);
    const dialogsOpened = await this.registerOwnerless(events);
    const first = dialogsOpened[0];
    const pcId = first?.pageContextId ?? '';
    const isRequestPage = first?.kind === 'requestPage';
    return ok({ pageContextId: isRequestPage ? pcId : '', formId: isRequestPage ? first.formId : '', own: true, dialogsOpened, events });
  }

  /**
   * Registers the first dialog of `events` as a page context of its own, so the caller can fill it
   * with bc_write_data and answer it with bc_respond_dialog (without a pageContextId its formId is
   * unaddressable), and the other dialogs under it. Reported like any tool's dialogs.
   */
  private async registerOwnerless(events: BCEvent[]): Promise<OpenedDialog[]> {
    const [first] = detectDialogs(events);
    if (!first) return [];
    const pcId = `session:page:report:${uuid().substring(0, 8)}`;
    this.repo.create(pcId, first.formId);
    this.repo.applyToPage(pcId, events);
    return [{ pageContextId: pcId, ...first },
      ...await registerDialogs(this.repo, pcId, events.filter(e => !(e.type === 'DialogOpened' && e.formId === first.formId)))];
  }

  private existing(pageContextId: string): Result<RequestPage, BCError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const root = ctx.forms.get(ctx.rootFormId)?.root;
    if (root?.properties.mappingHint !== 'RequestPage') {
      return err(new InputValidationError([{ path: 'pageContextId', message: `'${pageContextId}' is no report request page. Pass the pageContextId of a dialog with kind "requestPage". Nothing was sent.` }]));
    }
    return ok({ pageContextId, formId: ctx.rootFormId, own: false, dialogsOpened: [], events: [] });
  }

  /**
   * After a failed call. An error dialog BC left above the request page is closed first: its text
   * is the call's error, and left open the next request would make the modal reconcile close the
   * request page with it (live BC Online 29.2: a filter value BC cannot use is accepted when typed
   * and refused when the report runs, with an error dialog above the request page that stays open).
   * A request page this call opened is then closed, so the failed call leaves no dialog behind:
   * CloseForm cancels a request page (`NavRequestPage` closes with a null result, read as Cancel).
   * One the caller passed in stays open, to correct the value on.
   */
  private async abandon(page: RequestPage): Promise<void> {
    for (const modal of this.session.modalsAbove(page.formId)) {
      if (modal.mappingHint !== 'ErrorDialog') return;
      if (!await this.close(page, modal.formId)) return;
    }
    if (!page.own || !this.session.openFormIds.has(page.formId)) return;
    await this.close(page, page.formId);
  }

  private async close(page: RequestPage, formId: string): Promise<boolean> {
    const closed = await this.session.invoke({ type: 'CloseForm', formId }, e => e.type === 'InvokeCompleted');
    if (isErr(closed)) return false;
    this.repo.applyToPage(page.pageContextId, closed.value);
    this.repo.applyToOtherPages(closed.value, page.pageContextId);
    return true;
  }

  private async download(reportId: number, format: 'pdf' | 'excel' | 'word'): Promise<Result<RunReportOutput, BCError>> {
    const result = await this.session.runReportWithDownload(reportId, format);
    if (isErr(result)) return result;
    this.repo.applyToOtherPages(result.value.events);
    if (this.askedBeforeFile(result.value.events)) {
      // BC asked something before it rendered. The dialogs still open get page contexts, the
      // request page first, so the question can be answered.
      const open = result.value.events.filter(e => e.type !== 'DialogOpened' || this.session.openFormIds.has(e.formId));
      const dialogsOpened = await this.registerOwnerless(open);
      return ok({
        success: true, reportId, dialogsOpened, requiresDialogResponse: true,
        note: 'BC asked a question before it produced the file. Answer it with bc_respond_dialog: the file then comes in that result\'s downloads.',
        messages: allMessages(result.value.events), downloads: [], externalUris: [], replaySafe: false,
      });
    }

    const captured = await this.downloadService.capture(result.value.events, { timeoutMs: 120_000 });

    return ok({
      success: true,
      reportId,
      // The request/format dialogs were auto-driven and closed by
      // runReportWithDownload — don't return their stale formIds.
      dialogsOpened: [],
      requiresDialogResponse: false,
      messages: allMessages(result.value.events),
      downloads: captured.downloads,
      externalUris: captured.externalUris,
      replaySafe: false,
    });
  }
}
