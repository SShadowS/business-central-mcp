// src/services/addin-scripts.ts
//
// Event discovery for control add-ins. An add-in's event names exist only in its AL `controladdin`
// declaration and in the JS that raises them (`Microsoft.Dynamics.NAV.InvokeExtensibilityMethod(
// '<Event>', [...])`), never on the wire. The manifest names the scripts, so read them and look.
// A heuristic: an event raised through a variable or a wrapper is missed.
//
// Live Cronus29 (2026-12-07, scripts/probe-addins.ts PROBE_FETCH): relative `ScriptUrls` load from
// the web client base over the session; BusinessChartAddIn.js raises AddInReady, Refresh,
// DataPointClicked; PowerBIManagement.js ControlAddInReady and six more.

import type { BCHttpClient } from '../connection/bc-http.js';
import type { Logger } from '../core/logger.js';
import type { AddInNode } from '../protocol/form-node.js';

export interface AddInEvent {
  readonly name: string;
  /** Raised while the add-in starts up: the event AL usually waits for before sending data. */
  readonly startup?: true;
}

/** Total script bytes read per add-in (Power BI's powerbi.js alone is 580 KB). */
const MAX_SCRIPT_BYTES = 2_000_000;
/** The platform's own add-in host script, in every manifest: raises nothing of the add-in's. */
const PLATFORM_SHIM_RE = /(^|\/)js\/ScriptControlAddIn\.js(\?|$)/i;
const RAISE_RE = /InvokeExtensibilityMethod\(\s*(['"])([^'"]+)\1/g;

const raised = (text: string): string[] => [...text.matchAll(RAISE_RE)].map(m => m[2]!);
const escapeRe = (s: string): string => s.replace(/[$]/g, '\\$');

/** The `{...}` body of `function name(` or `name = function (` in any of the files. */
function functionBody(name: string, files: readonly string[]): string | undefined {
  const re = new RegExp(`(?:function\\s+${escapeRe(name)}\\s*\\(|\\b${escapeRe(name)}\\s*=\\s*function\\s*\\()`);
  for (const file of files) {
    const m = re.exec(file);
    if (!m) continue;
    const open = file.indexOf('{', m.index);
    if (open < 0) continue;
    // ponytail: counts braces in strings and comments too; fine for the startup functions seen live.
    let depth = 0;
    for (let i = open; i < file.length; i++) {
      if (file[i] === '{') depth++;
      else if (file[i] === '}' && --depth === 0) return file.slice(open, i + 1);
    }
  }
  return undefined;
}

/** How many calls deep the startup script is followed (live BusinessChart needs 2). */
const STARTUP_CALL_DEPTH = 3;

/**
 * The events the add-in's scripts raise, in order of first appearance, startup ones first. Startup
 * = raised by the manifest's startup script itself, or by functions it calls, up to
 * STARTUP_CALL_DEPTH levels (live BusinessChart: Initialize -> raiseAddInReady -> AddInReady).
 */
export function scanEvents(startupScript: string, files: readonly string[]): AddInEvent[] {
  const startup = new Set<string>();
  const visited = new Set<string>(['InvokeExtensibilityMethod']);
  const walk = (text: string, depth: number): void => {
    raised(text).forEach(e => startup.add(e));
    if (depth >= STARTUP_CALL_DEPTH) return;
    for (const [, fn] of text.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (visited.has(fn!)) continue;
      visited.add(fn!);
      const body = functionBody(fn!, files);
      if (body) walk(body, depth + 1);
    }
  };
  walk(startupScript, 0);
  const names = new Set([...startup, ...files.flatMap(raised)]);
  return [...names].map(name => (startup.has(name) ? { name, startup: true as const } : { name }));
}

export class AddInScriptScanner {
  private readonly cache = new Map<string, Promise<AddInEvent[]>>();

  constructor(
    private readonly http: BCHttpClient,
    private readonly baseUrl: string,
    private readonly logger: Logger,
  ) {}

  /** The add-in's events, scanned once per add-in name and manifest version. */
  events(node: AddInNode): Promise<AddInEvent[]> {
    const m = node.manifest;
    if (!m) return Promise.resolve([]);
    const key = `${node.addInName}|${m.version}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.scan(m.scriptUrls, m.script);
      this.cache.set(key, hit);
    }
    return hit;
  }

  private async scan(scriptUrls: readonly string[], startupScript: string): Promise<AddInEvent[]> {
    const files: string[] = [];
    let budget = MAX_SCRIPT_BYTES;
    for (const url of scriptUrls) {
      if (budget <= 0) break;
      if (!this.isOwnFile(url)) continue;
      try {
        const p = await this.http.get(url, { maxBytes: budget, timeoutMs: 20_000 });
        budget -= p.bytes.length;
        files.push(p.bytes.toString('utf8'));
      } catch (e) {
        this.logger.warn(`Add-in script not read: ${url}: ${(e as Error).message}`);
      }
    }
    return scanEvents(startupScript, files);
  }

  /** Same origin as BC (never a CDN or third-party URL), and not the platform shim. */
  private isOwnFile(url: string): boolean {
    const base = this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`;
    try {
      const resolved = new URL(url, base);
      return resolved.origin === new URL(base).origin && !PLATFORM_SHIM_RE.test(resolved.pathname);
    } catch {
      return false;
    }
  }
}
