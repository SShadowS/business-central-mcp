/**
 * Probe (issue #68): which sections does a ListPlus page with an embedded ListPart get, and what
 * does BC send for its hosted parts? Fixture page 50994 (ListPlus on Customer, matrix ListPart on a
 * temporary table filled in OnAfterGetCurrRecord, Summary FactBox).
 *
 * Run: BC_BASE_URL=http://cronus29/BC BC_USERNAME=sshadows BC_PASSWORD=1234 \
 *      BC_TENANT_ID=default npx tsx scripts/probe-listplus-parts.ts [pageId] [bookmark]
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
import type { BCEvent } from '../src/protocol/types.js';

const quiet: Logger = { debug: () => {}, info: () => {}, warn: (m) => console.error('[warn]', m), error: (m) => console.error('[error]', m) };

function walk(node: unknown, path: string, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  const n = node as Record<string, unknown>;
  if (n['t'] === 'fhc' || (n['t'] === 'lf' && path !== '')) {
    const keep = ['t', 'ServerId', 'Caption', 'DesignName', 'IsSubForm', 'IsPart', 'State', 'Visible', 'PageType'];
    out.push(`${path} ${JSON.stringify(Object.fromEntries(Object.entries(n).filter(([k]) => keep.includes(k))))} children=${Array.isArray(n['Children']) ? (n['Children'] as unknown[]).length : 0}`);
  }
  const kids = n['Children'];
  if (Array.isArray(kids)) kids.forEach((k, i) => walk(k, `${path}/c[${i}]`, out));
}

async function main(): Promise<void> {
  const [pageId = '50994', bookmark] = process.argv.slice(2);
  const cfg = loadConfig();
  const auth = new NTLMAuthProvider({ baseUrl: cfg.bc.baseUrl, username: cfg.bc.username, password: cfg.bc.password, tenantId: cfg.bc.tenantId }, quiet);
  if (isErr(await auth.authenticate())) { console.error('AUTH FAILED'); process.exit(1); }
  const conn = new ConnectionFactory(auth, cfg.bc, quiet);
  const repo = new PageContextRepository();
  const session = unwrap(await new SessionFactory(conn, new EventDecoder(), new InteractionEncoder(cfg.bc.clientVersionString), quiet, cfg.bc.tenantId).create());
  const seen: BCEvent[] = [];
  const origInvoke = session.invoke.bind(session);
  (session as unknown as { invoke: typeof session.invoke }).invoke = async (i, p) => {
    const r = await origInvoke(i, p);
    if (!isErr(r)) seen.push(...r.value);
    return r;
  };
  const pages = new PageService(session, repo, quiet);
  const page = unwrap(await pages.openPage(pageId, bookmark ? { bookmark } : undefined));
  console.log('pageType', page.pageType, 'caption', page.forms.get(page.rootFormId)?.root.properties.caption);
  for (const [id, s] of page.sections) console.log('section', id, s.kind, 'form', s.formId, 'rep', s.repeaterControlPath ?? '-', 'valid', s.valid);
  for (const e of seen) {
    if (e.type === 'FormCreated' || e.type === 'DialogOpened') {
      const out: string[] = [];
      walk(e.controlTree, '', out);
      console.log(e.type, e.formId, '\n  ' + out.join('\n  '));
    }
  }
  const ctx = repo.get(page.pageContextId)!;
  for (const [fid, f] of ctx.forms) console.log('form', fid, 'rows', [...f.rows.entries()].map(([k, v]) => `${k}:${v.length}`).join(','));
  await pages.closePage(page.pageContextId, { discardChanges: true });
  await session.close();
  process.exit(0);
}
main().catch((e) => { console.error('CRASHED:', e); process.exit(1); });
