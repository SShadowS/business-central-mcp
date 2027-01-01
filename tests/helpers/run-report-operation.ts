import { RunReportOperation } from '../../src/operations/run-report.js';
import { ReportFilterService } from '../../src/services/report-filter-service.js';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import type { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { DownloadService } from '../../src/services/download-service.js';

/** A RunReportOperation wired as the server entry points wire it. */
export function makeRunReport(session: BCSession, repo: PageContextRepository, downloads: DownloadService): RunReportOperation {
  return new RunReportOperation(session, repo, downloads, new ReportFilterService(session, repo, createNullLogger()));
}
