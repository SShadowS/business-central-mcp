/**
 * Probe: what does BC send for control add-ins (`usercontrol`)? Lists the add-in controls in each
 * opened form's tree (`ssc` with `ControlAddIn`) and every raw change of type MethodInvoked /
 * EventRaisedChange / extension-object handler, which EventDecoder drops today.
 *
 * Run: BC_BASE_URL=... BC_USERNAME=... BC_PASSWORD=... BC_TENANT_ID=default \
 *      npx tsx scripts/probe-addins.ts search "<tell me text>"
 *      npx tsx scripts/probe-addins.ts open <pageId> [bookmark] [raise:<ctrlPath>:<event>[:<jsonArg>]]
 * Raw handler dump goes to $PROBE_OUT (default ./addin-probe.json).
 */
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/core/config.js';
import { NTLMAuthProvider } from '../src/connection/auth/ntlm-provider.js';
import { ConnectionFactory } from '../src/connection/connection-factory.js';
import { EventDecoder } from '../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../src/protocol/interaction-encoder.js';
import { SessionFactory } from '../src/session/session-factory.js';
import { PageContextRepository } from '../src/protocol/page-context-repo.js';
import { PageService } from '../src/services/page-service.js';
import { SearchService } from '../src/services/search-service.js';
import { NavigationService } from '../src/services/navigation-service.js';
import { ActionService } from '../src/services/action-service.js';
import { ExecuteActionOperation } from '../src/operations/execute-action.js';
import { stubDownloadService } from '../tests/integration/helpers/download-service.js';
import { isErr, unwrap } from '../src/core/result.js';
import type { Logger } from '../src/core/logger.js';
import type { BCEvent } from '../src/protocol/types.js';

const quiet: Logger = { debug: () => {}, info: () => {}, warn: (m) => console.error('[warn]', m), error: (m) => console.error('[error]', m) };
const raw: unknown[] = [];

class CapturingDecoder extends EventDecoder {
  override decode(handlers: unknown[]): BCEvent[] {
    raw.push(...handlers);
    return super.decode(handlers);
  }
}

function addIns(node: unknown, path: string, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  const n = node as Record<string, unknown>;
  if (n['ControlAddIn'] !== undefined) {
    out.push(`${path} t=${n['t']} design=${n['DesignName']} caption=${n['Caption'] ?? ''} addin=${String(n['ControlAddIn']).split(';')[0]} visible=${n['Visible'] ?? true}`);
  }
  if (n['LogicalChanges']) out.push(`${path} LogicalChanges: ${JSON.stringify(n['LogicalChanges']).slice(0, 400)}`);
  const kids = n['Children'];
  if (Array.isArray(kids)) kids.forEach((k, i) => addIns(k, path === '' && n['t'] === 'lf' ? `server:c[${i}]` : `${path}/c[${i}]`, out));
}

function addInChanges(): string[] {
  const out: string[] = [];
  const s = JSON.stringify(raw);
  // Walk every object; report changes whose t is one of the add-in kinds.
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const t = o['t'];
    if (t === 'MethodInvoked' || t === 'mich' || t === 'EventRaisedChange' || (typeof t === 'string' && /ExtensionObject/i.test(t))) {
      out.push(JSON.stringify(o).slice(0, 600));
    }
    Object.values(o).forEach(visit);
  };
  visit(raw);
  const handlerTypes = new Set<string>();
  for (const h of raw) if (h && typeof h === 'object' && 'handlerType' in (h as object)) handlerTypes.add(String((h as Record<string, unknown>)['handlerType']));
  out.push(`handlerTypes: ${[...handlerTypes].join(', ')} (raw ${s.length} chars)`);
  return out;
}

async function main(): Promise<void> {
  const [mode, a, b, c] = process.argv.slice(2);
  const cfg = loadConfig();
  const auth = new NTLMAuthProvider({ baseUrl: cfg.bc.baseUrl, username: cfg.bc.username, password: cfg.bc.password, tenantId: cfg.bc.tenantId }, quiet);
  if (isErr(await auth.authenticate())) { console.error('AUTH FAILED'); process.exit(1); }
  const conn = new ConnectionFactory(auth, cfg.bc, quiet);
  const repo = new PageContextRepository();
  const session = unwrap(await new SessionFactory(conn, new CapturingDecoder(), new InteractionEncoder(cfg.bc.clientVersionString), quiet, cfg.bc.tenantId).create());

  if (mode === 'search') {
    const res = unwrap(await new SearchService(session, repo, quiet).search(a!));
    for (const r of res) console.log(JSON.stringify(r).slice(0, 200));
  } else {
    const pages = new PageService(session, repo, quiet);
    // `drill <listPageId> <rowBookmark>`: open the list, then the row's card the way bc_navigate does.
    const page = mode === 'drill'
      ? unwrap(await new NavigationService(session, repo, quiet).drillDown(unwrap(await pages.openPage(a!)).pageContextId, b!)).targetPageContext
      : unwrap(await pages.openPage(a!, b && b !== '-' ? { bookmark: b } : undefined));
    console.log('opened', page.pageType, page.forms.get(page.rootFormId)?.root.properties.caption);
    if (process.env.PROBE_ACTION) {
      // Run an action on the opened page (bc_execute_action path) and probe what it opens.
      raw.length = 0;
      const exec = new ExecuteActionOperation(new ActionService(session, repo, quiet), repo, new NavigationService(session, repo, quiet), stubDownloadService(quiet), 100);
      const out = await exec.execute({ pageContextId: page.pageContextId, action: process.env.PROBE_ACTION, ...(process.env.PROBE_SECTION ? { section: process.env.PROBE_SECTION } : {}) });
      console.log('action', process.env.PROBE_ACTION, isErr(out) ? `ERR ${out.error.message}` : JSON.stringify(out.value.openedPages ?? out.value).slice(0, 300));
    }
    const rows = [...page.forms.get(page.rootFormId)!.rows.values()][0] ?? [];
    console.log('first rows:', rows.slice(0, 3).map(r => r.bookmark).join(' '));
    const trees: string[] = [];
    const found: { formId: string; path: string; addIn: string }[] = [];
    const visitTrees = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(visitTrees); return; }
      if (!v || typeof v !== 'object') return;
      const o = v as Record<string, unknown>;
      if (o['t'] === 'lf' && o['ServerId']) {
        const out: string[] = [];
        addIns(o, '', out);
        for (const line of out) { const p = line.split(' ')[0]!; if (p.startsWith('server:')) found.push({ formId: String(o['ServerId']), path: p, addIn: /addin=(\S+)/.exec(line)?.[1] ?? '' }); }
        if (out.length) trees.push(`lf ${o['ServerId']} ${o['Caption'] ?? ''}\n    ${out.join('\n    ')}`);
      }
      Object.values(o).forEach(visitTrees);
    };
    visitTrees(raw);
    console.log('ADD-IN CONTROLS:\n  ' + (trees.join('\n  ') || '(none)'));
    console.log('ADD-IN CHANGES (open):\n  ' + addInChanges().join('\n  '));

    // PROBE_FETCH=1: fetch each add-in manifest's script URLs over the session's HTTP client.
    if (process.env.PROBE_FETCH) {
      const http = conn.createHttpClient();
      const manifests = new Map<string, Record<string, unknown>>();
      const collect = (v: unknown): void => {
        if (Array.isArray(v)) { v.forEach(collect); return; }
        if (!v || typeof v !== 'object') return;
        const o = v as Record<string, unknown>;
        if (typeof o['ControlAddIn'] === 'string' && o['ControlAddInManifest']) manifests.set(o['ControlAddIn'], o['ControlAddInManifest'] as Record<string, unknown>);
        Object.values(o).forEach(collect);
      };
      collect(raw);
      console.log('httpBaseUrl', conn.httpBaseUrl);
      for (const [name, m] of manifests) {
        console.log(`MANIFEST ${name}: Script=${JSON.stringify(m['Script'])} keys=${Object.keys(m).join(',')}`);
        for (const entry of (m['ScriptUrls'] as unknown[][] | undefined) ?? []) {
          const url = String(entry[0]);
          try {
            const p = await http.get(url, { maxBytes: 2_000_000, timeoutMs: 20_000 });
            const text = p.bytes.toString('utf8');
            const raises = [...text.matchAll(/InvokeExtensibilityMethod\(\s*['"]([^'"]+)['"]/g)].map(x => x[1]);
            console.log(`  ${url.slice(0, 110)} -> ${p.contentType} ${p.bytes.length}B raises=${JSON.stringify([...new Set(raises)])}`);
          } catch (e) { console.log(`  ${url.slice(0, 110)} -> ERR ${(e as Error).message.slice(0, 160)}`); }
        }
      }
    }

    // PROBE_RAISE="Event1;Event2=[args]": raise those add-in events, in order, on the last add-in found.
    // PROBE_TARGET=<add-in name>: raise on the last add-in of that name (a hosted part's own form).
    const target = process.env.PROBE_TARGET ? found.filter(f => f.addIn === process.env.PROBE_TARGET).at(-1) : found.at(-1);
    // An entry may carry its arguments as a JSON array: Echo=["hi"]. Entries split on ';'.
    for (const spec of (process.env.PROBE_RAISE ?? '').split(';').filter(Boolean)) {
      if (!target) { console.log('no add-in to raise on'); break; }
      const [event, argsJson] = spec.split(/=(.*)/s) as [string, string | undefined];
      raw.length = 0;
      const r = await session.invoke(
        { type: 'InvokeExtensibilityMethod', formId: target.formId, controlPath: target.path, methodName: event, args: argsJson ? JSON.parse(argsJson) as unknown[] : [] },
        (e: BCEvent) => e.type === 'InvokeCompleted',
      );
      console.log(`raise ${event} on ${target.formId} ${target.path}:`, isErr(r) ? `ERR ${r.error.message}` : r.value.map(e => e.type).join(','));
      console.log('  ' + addInChanges().join('\n  '));
    }
    void c;
    await pages.closePage(page.pageContextId, { discardChanges: true });
  }
  writeFileSync(process.env.PROBE_OUT ?? 'addin-probe.json', JSON.stringify(raw, null, 1));
  await session.close();
  process.exit(0);
}
main().catch((e) => { console.error('CRASHED:', e); process.exit(1); });
