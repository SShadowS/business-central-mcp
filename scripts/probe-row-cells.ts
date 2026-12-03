/**
 * Probe (issue #66), read-only: the raw DataLoaded row cells and the repeater columns of a
 * list page, to see how BC sends each cell (e.g. the column named in IndentationControls).
 *
 * Run: BC_BASE_URL=http://cronus29/BC BC_USERNAME=sshadows BC_PASSWORD=1234 \
 *      BC_TENANT_ID=default npx tsx scripts/probe-row-cells.ts [pageId] [rows]
 */
import { loadConfig } from '../src/core/config.js';
import { NTLMAuthProvider } from '../src/connection/auth/ntlm-provider.js';
import { ConnectionFactory } from '../src/connection/connection-factory.js';
import { EventDecoder } from '../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../src/protocol/interaction-encoder.js';
import { SessionFactory } from '../src/session/session-factory.js';
import { PageContextRepository } from '../src/protocol/page-context-repo.js';
import { PageService } from '../src/services/page-service.js';
import { isErr, unwrap } from '../src/core/result.js';
import type { Logger } from '../src/core/logger.js';

const quiet: Logger = { debug: () => {}, info: () => {}, warn: (m) => console.error('[warn]', m), error: (m) => console.error('[error]', m) };

async function main(): Promise<void> {
  const [pageId = '16', n = '3'] = process.argv.slice(2);
  const cfg = loadConfig();
  const auth = new NTLMAuthProvider({ baseUrl: cfg.bc.baseUrl, username: cfg.bc.username, password: cfg.bc.password, tenantId: cfg.bc.tenantId }, quiet);
  if (isErr(await auth.authenticate())) { console.error('AUTH FAILED'); process.exit(1); }
  const conn = new ConnectionFactory(auth, cfg.bc, quiet);
  const repo = new PageContextRepository();
  const session = unwrap(await new SessionFactory(conn, new EventDecoder(), new InteractionEncoder(cfg.bc.clientVersionString), quiet, cfg.bc.tenantId).create());
  const page = unwrap(await new PageService(session, repo, quiet).openPage(pageId));
  for (const form of page.forms.values()) {
    for (const [path, rows] of form.rows) {
      console.log(`form ${form.formId} repeater ${path}: ${rows.length} rows`);
      for (const r of rows.slice(0, Number(n))) console.log('  ', JSON.stringify(r.cells));
    }
  }
  const tree = JSON.stringify(page.forms.get(page.rootFormId)!.root);
  for (const m of tree.matchAll(/"(Indent[A-Za-z]*)":([^,}]*)/g)) console.log('tree:', m[0]);
  await session.close();
  process.exit(0);
}
main().catch((e) => { console.error('CRASHED:', e); process.exit(1); });
