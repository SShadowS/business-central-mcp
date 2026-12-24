import { v4 as uuid } from 'uuid';
import { ok, err, isErr, type Result } from '../core/result.js';
import { InputValidationError, type BCError } from '../core/errors.js';
import { raisedError } from '../protocol/error-classifier.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { allMessages, awaitsAnswer, detectDialogs, registerDialogs, type OpenedDialog, type ShownMessage } from '../protocol/mutation-result.js';
import type { Download, DownloadService } from '../services/download-service.js';

export interface RunReportInput {
  reportId: string;
  format?: 'pdf' | 'excel' | 'word';
}

export interface RunReportOutput {
  success: boolean;
  reportId: number;
  /**
   * The dialogs the run opened, each with its own pageContextId. The request page (kind
   * "requestPage") comes first: fill it with bc_write_data, run or cancel it with bc_respond_dialog.
   */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /** AL `Message()` texts, and an error BC raised although the request page opened (type Error). */
  messages: ShownMessage[];
  /** Captured report output(s) when format was specified; empty otherwise. */
  downloads: Download[];
  externalUris: Array<{ uri: string; style: string }>;
  /** Always false: re-running runs the report (and any processing/posting it does) again. */
  replaySafe: false;
}

export class RunReportOperation {
  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly downloadService: DownloadService,
  ) {}

  async execute(input: RunReportInput): Promise<Result<RunReportOutput, BCError>> {
    // Number() rejects trailing garbage ("12abc" -> NaN) that parseInt would
    // silently truncate; Number.isInteger rejects NaN and fractions.
    const reportId = Number(input.reportId);
    if (!Number.isInteger(reportId)) {
      return err(new InputValidationError([{
        path: 'reportId', message: `Invalid reportId "${input.reportId}": must be a whole number, e.g. "6" for Trial Balance.`,
      }]));
    }

    if (input.format) {
      return this.executeWithDownload(reportId, input.format);
    }

    const result = await this.session.runReport(reportId);

    if (isErr(result)) return result;

    const events = result.value;
    this.repo.applyToOtherPages(events);
    // An error in OnInitReport or OnOpenPage: no request page, the report did not run.
    const raised = awaitsAnswer(events) ? null : raisedError(events);
    if (raised) return err(raised);
    const [first] = detectDialogs(events);

    // The first dialog opened is the request page. Register it as a page context so
    // the caller can fill parameters with bc_write_data and run the report with
    // bc_respond_dialog — without a pageContextId its formId is unaddressable. It is
    // reported like any tool's dialog: first in dialogsOpened.
    const dialogsOpened: OpenedDialog[] = [];
    if (first) {
      const pcId = `session:page:report:${uuid().substring(0, 8)}`;
      this.repo.create(pcId, first.formId);
      this.repo.applyToPage(pcId, events);
      dialogsOpened.push({ pageContextId: pcId, ...first },
        ...await registerDialogs(this.repo, pcId, events.filter(e => !(e.type === 'DialogOpened' && e.formId === first.formId))));
    }

    return ok({
      success: true,
      reportId,
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      messages: allMessages(events),
      downloads: [],
      externalUris: [],
      replaySafe: false,
    });
  }

  private async executeWithDownload(
    reportId: number,
    format: 'pdf' | 'excel' | 'word',
  ): Promise<Result<RunReportOutput, BCError>> {
    const result = await this.session.runReportWithDownload(reportId, format);
    if (isErr(result)) return result;
    this.repo.applyToOtherPages(result.value.events);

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
