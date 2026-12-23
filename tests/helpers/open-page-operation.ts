import { FilterService } from '../../src/services/filter-service.js';
import { DataService } from '../../src/services/data-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { PageService } from '../../src/services/page-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import type { PageContextRepository } from '../../src/protocol/page-context-repo.js';

/** An OpenPageOperation with the real services it needs, wired as in the server entry points. */
export function makeOpenPage(session: BCSession, repo: PageContextRepository, pages?: PageService): OpenPageOperation {
  const logger = createNullLogger();
  const filters = new FilterService(session, repo, logger);
  const readData = new ReadDataOperation(new DataService(session, repo, logger), filters, new SortService(session, repo, logger), repo);
  return new OpenPageOperation(pages ?? new PageService(session, repo, logger), { readData, filters, logger });
}
