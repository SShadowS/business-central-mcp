/**
 * Probe (issue #64): what does BC send for the card a list's New opens, before anything
 * activates a control in it? Sends only InvokeAction(New) and CloseForm, like the browser's
 * New then Back, so nothing is inserted; prints the list's row count before and after.
 *
 * Run: BC_BASE_URL=http://cronus29/BC BC_USERNAME=sshadows BC_PASSWORD=1234 \
 *      BC_TENANT_ID=default npx tsx scripts/probe-new-draft.ts [listPageId]
 */
import { loadConfig } from '../src/core/config.js';
import { NTLMAuthProvider } from '../src/connection/auth/ntlm-provider.js';
import { ConnectionFactory } from '../src/connection/connection-factory.js';
import { EventDecoder } from '../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../src/protocol/interaction-encoder.js';
import { SessionFactory } from '../src/session/session-factory.js';
import { PageContextRepository } from '../src/protocol/page-context-repo.js';
import { PageService } from '../src/services/page-service.js';
import { repeaters } from '../src/protocol/form-views.js';
import { isErr, unwrap } from '../src/core/result.js';
import type { Logger } from '../src/core/logger.js';
import type { BCEvent } from '../src/protocol/types.js';
import { ActionService } from '../src/services/action-service.js';
import { NavigationService } from '../src/services/navigation-service.js';
import { ExecuteActionOperation } from '../src/operations/execute-action.js';
import { stubDownloadService } from '../tests/integration/helpers/download-service.js';

const quiet: Logger = { debug: () => {}, info: () => {}, warn: (m) => console.error('[warn]', m), error: (m) => console.error('[error]', m) };

async function main(): Promise<void> {
  const [listId = '9305'] = process.argv.slice(2);
  const cfg = loadConfig();
  const auth = new NTLMAuthProvider({ baseUrl: cfg.bc.baseUrl, username: cfg.bc.username, password: cfg.bc.password, tenantId: cfg.bc.tenantId }, quiet);
  if (isErr(await auth.authenticate())) { console.error('AUTH FAILED'); process.exit(1); }
  const conn = new ConnectionFactory(auth, cfg.bc, quiet);
  const repo = new PageContextRepository();
  const session = unwrap(await new SessionFactory(conn, new EventDecoder(), new InteractionEncoder(cfg.bc.clientVersionString), quiet, cfg.bc.tenantId).create());
  const pages = new PageService(session, repo, quiet);

  const count = async (): Promise<number> => {
    const p = unwrap(await pages.openPage(listId));
    const f = p.forms.get(p.rootFormId)!;
    const n = [...f.rows.values()].reduce((a, r) => a + r.length, 0);
    await pages.closePage(p.pageContextId, { discardChanges: true });
    return n;
  };
  console.log('rows before:', await count());

  const list = unwrap(await pages.openPage(listId));
  if (process.argv[3] === 'tool') {
    // The bc_execute_action path (child-form hydration included), then bc_close_page.
    const exec = new ExecuteActionOperation(new ActionService(session, repo, quiet), repo, new NavigationService(session, repo, quiet), stubDownloadService(quiet), 100);
    const out = unwrap(await exec.execute({ pageContextId: list.pageContextId, action: 'New' }));
    const card = out.openedPages[0]!;
    const ctx = repo.get(card.pageContextId)!;
    console.log('opened', card.caption, 'bookmark', ctx.forms.get(ctx.rootFormId)!.root.properties.bookmark);
    console.log('close', JSON.stringify(unwrap(await pages.closePage(card.pageContextId, { discardChanges: true }))).slice(0, 200));
    await pages.closePage(list.pageContextId, { discardChanges: true });
    console.log('rows after:', await count());
    await session.close();
    process.exit(0);
  }
  const root = list.forms.get(list.rootFormId)!;
  const [repPath] = [...repeaters(root.root).keys()];
  const events = unwrap(await session.invoke(
    { type: 'InvokeAction', formId: list.rootFormId, controlPath: `${repPath}/cr/c[0]`, systemAction: 10 },
    (e: BCEvent) => e.type === 'InvokeCompleted',
  ));
  let cardId: string | undefined;
  for (const e of events) {
    if (e.type === 'FormCreated' && !cardId) {
      cardId = e.formId;
      const t = e.controlTree as Record<string, unknown>;
      const top = Object.fromEntries(Object.entries(t).filter(([k, v]) => typeof v !== 'object' || k === 'Metadata'));
      console.log('FormCreated', e.formId, JSON.stringify(top).slice(0, 1500));
    } else if (e.type === 'PropertyChanged' && e.controlPath === 'server:') {
      console.log('PropertyChanged server:', e.formId, e.refFormId, JSON.stringify(e.changes).slice(0, 400));
    } else if (e.type === 'BookmarkChanged' || e.type === 'DataLoaded') {
      console.log(e.type, JSON.stringify(e).slice(0, 300));
    }
  }
  if (cardId) {
    const closed = await session.invoke({ type: 'CloseForm', formId: cardId }, (e: BCEvent) => e.type === 'InvokeCompleted');
    console.log('CloseForm', isErr(closed) ? closed.error.message : closed.value.map(e => e.type).join(','));
  }
  await pages.closePage(list.pageContextId, { discardChanges: true });
  console.log('rows after:', await count());
  await session.close();
  process.exit(0);
}
main().catch((e) => { console.error('CRASHED:', e); process.exit(1); });
