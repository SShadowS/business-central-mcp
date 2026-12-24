// Coverage ledger: what the decompiled BC client can send or accept, next to what we handle.
// `scan` (scripts/coverage.ts) reads BC's side from reference/, which is not in git, and writes the
// names to scripts/coverage-ledger.json. `checkLedger` runs in the unit tests and needs only the ledger and
// our own source. Regex is enough: ILSpy output is uniform and these surfaces are declarative.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIELD_TYPES } from '../src/protocol/form-node.js';
import { PAGE_TYPE_MAP } from '../src/protocol/form-tree-builder.js';
import { FilterOperation, SystemAction } from '../src/protocol/types.js';
import { CHANGE_TYPES } from '../src/protocol/wire-types.js';

export type Status = 'supported' | 'partial' | 'ignored' | 'gap' | 'new';

export interface LedgerItem {
  /** BC versions whose decompiled source has it. Empty: we know it from elsewhere (see `note`). */
  in: string[];
  status: Status;
  /** Why it is ignored, what is missing, or where it is handled. Required for ignored and partial. */
  note?: string;
  /** gap: 1 = the user loses text or an outcome, 2 = a capability or state we lack, 3 = minor. */
  prio?: 1 | 2 | 3;
  /** supported/partial: text in src/ that handles it, when the static check cannot see it by itself. */
  by?: string;
}

export interface Ledger {
  versions: string[];
  items: Record<string, LedgerItem>;
}

const UI = 'Microsoft.Dynamics.Framework.UI';
const WEB = `${UI}.Web`;
const BASE = `${UI}.WebBase`;
const NAV_UI = 'Microsoft.Dynamics.Nav.Client.UI';
const NAV_TYPES = 'Microsoft.Dynamics.Nav.Types';

export const ENUMS = [
  'SystemAction', 'PageType', 'UriToShowStyle', 'CompletedInteractionReason', 'StyleView', 'ValidationSeverity',
  'ClientLogicalFormState', 'FormCloseBehavior', 'PromptAction', 'FilterOperation', 'FieldClass',
] as const;

/** Assemblies a surface is read from. An item is only reported as gone when all of them were there. */
export const SURFACES: Record<string, readonly string[]> = {
  handler: [WEB],
  change: [WEB],
  event: [UI],
  controlEvent: [UI, WEB],
  interaction: [UI, WEB, BASE],
  type: [UI, WEB, NAV_UI],
  prop: [UI, WEB],
  ...Object.fromEntries(ENUMS.map(e => [`enum.${e}`, [UI, WEB, NAV_UI, NAV_TYPES]])),
};

export interface Extracted {
  /** Item key -> class or enum value behind it, for the reader of the scan output. */
  items: Map<string, string>;
  missingAssemblies: string[];
}

const files = (dir: string, ext: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith(ext)).map(f => join(dir, f));

/**
 * The text of each top-level type, by name. Works for one file per class and for one
 * `*.decompiled.cs` per assembly, so nothing is looked up by file name.
 */
export function splitTypes(source: string): { name: string; text: string }[] {
  // `namespace X;` leaves types unindented, `namespace X {` puts one tab before them; one tab deeper
  // than that is a nested type, which stays part of its parent.
  const indent = /^namespace [\w.]+;/m.test(source) ? '' : '\\t';
  const re = new RegExp(`^${indent}(?:public|internal)[\\w ]*? (?:class|enum|struct|interface) (\\w+)`, 'gm');
  const starts = [...source.matchAll(re)];
  return starts.map((m, i) => ({ name: m[1]!, text: source.slice(m.index, starts[i + 1]?.index) }));
}

export function extractFrom(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const add = (surface: string, name: string, detail = ''): void => { if (!out.has(`${surface}:${name}`)) out.set(`${surface}:${name}`, detail); };
  const each = (text: string, re: RegExp, surface: string, detail = ''): void => {
    for (const m of text.matchAll(re)) add(surface, (m[1] ?? m[2])!, detail);
  };

  each(source, /"DN\.(\w+Handler|CallbackResponseProperties)"/g, 'handler');
  each(source, /new LogicalControlEventRaisedChange\([\w.]+, "(\w+)"/g, 'controlEvent');
  each(source, /\bInteractionName [=!]= "(\w+)"/g, 'interaction');
  each(source, /\binteractionName [=!]= "(\w+)"/g, 'interaction');
  each(source, /const string (?:InvokeExtensibilityMethodName|\w*InteractionName) = "([A-Z]\w+)"/g, 'interaction');
  for (const m of source.matchAll(/\[TypeAlias\("([^"]+)"[^\]]*\)\]\s*(?:\[[^\]]*\]\s*)*(?:public|internal)[\w ]* class (\w+)/g)) add('type', m[1]!, m[2]);

  for (const { name, text } of splitTypes(source)) {
    if (name === 'BrowserLogicalChangeTypeIds') each(text, /=> "(\w+)"/g, 'change');
    if (name === 'InteractionExecutionStrategyFactory') each(text, /\{\s*"(\w+)",\s*\(\) => new/g, 'interaction');
    if (/^UISession\w+EventRaisedChange$/.test(name)) each(text, /: base\("(\w+)"/g, 'event');
    if (/Observer$/.test(name)) {
      each(text, /(?:RegisterChangedProperty|OnObservedControlPropertyChanged)\("([\w.]+)"/g, 'prop', name);
      each(text, /new LogicalControlPropertyChange\([^,;]+, "([\w.]+)"|\.Add\("(Data\.[\w.]+)"/g, 'prop', name);
      each(text, /case "([\w.]+)":|^\s*"([\w.]+)" =>/gm, 'prop', name);
    }
    if ((ENUMS as readonly string[]).includes(name) && /\benum /.test(text)) {
      for (const [member, value] of enumMembers(text)) add(`enum.${name}`, member, String(value));
    }
  }
  return out;
}

export function enumMembers(text: string): [string, number][] {
  const body = /\benum \w+[^{]*\{([^}]*)\}/.exec(text)?.[1] ?? '';
  let next = 0;
  return body.split(',').map(p => p.replace(/\[[^\]]*\]|\/\/.*$/gm, '').trim()).filter(Boolean).map((p) => {
    const [member, value] = p.split('=').map(s => s.trim());
    if (value !== undefined) next = Number(value);
    return [member!, next++];
  });
}

/** Read BC's side from a decompiled folder with one subfolder per assembly. */
export function extract(decompiledDir: string): Extracted {
  const items = new Map<string, string>();
  const missingAssemblies: string[] = [];
  for (const assembly of new Set(Object.values(SURFACES).flat())) {
    const dir = join(decompiledDir, assembly);
    if (!existsSync(dir)) { missingAssemblies.push(assembly); continue; }
    for (const file of files(dir, '.cs')) {
      for (const [key, detail] of extractFrom(readFileSync(file, 'utf8'))) if (!items.has(key)) items.set(key, detail);
    }
  }
  return { items, missingAssemblies };
}

export const surfaceOf = (key: string): string => key.slice(0, key.indexOf(':'));

/** Fold one version's scan into the ledger. `gone`: items of an earlier version that this one lacks. */
export function mergeScan(ledger: Ledger, version: string, scan: Extracted): { ledger: Ledger; added: string[]; gone: string[]; notScanned: string[] } {
  const items: Record<string, LedgerItem> = {};
  const added: string[] = [];
  const gone: string[] = [];
  const complete = (surface: string): boolean => !(SURFACES[surface] ?? []).some(a => scan.missingAssemblies.includes(a));
  const versions = [...new Set([...ledger.versions, version])].sort(byVersion);
  for (const key of [...new Set([...Object.keys(ledger.items), ...scan.items.keys()])].sort()) {
    const old = ledger.items[key];
    const found = scan.items.has(key);
    if (!old) added.push(key);
    // An incomplete assembly set says nothing about what is missing, so keep an earlier finding.
    const keep = (old?.in ?? []).filter(v => v !== version || !complete(surfaceOf(key)));
    if (old && !found && old.in.length > 0 && complete(surfaceOf(key))) gone.push(key);
    items[key] = { ...(old ?? { status: 'new' as const }), in: [...new Set([...keep, ...(found ? [version] : [])])].sort(byVersion) };
  }
  return { ledger: { versions, items }, added, gone, notScanned: Object.keys(SURFACES).filter(s => !complete(s)) };
}

const byVersion = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/** One item per line and sorted, so a diff of the file is the difference between two BC versions. */
export function formatLedger(ledger: Ledger): string {
  const lines = Object.keys(ledger.items).sort().map((key) => {
    const { in: versions, status, prio, by, note } = ledger.items[key]!;
    return `    ${JSON.stringify(key)}: ${JSON.stringify({ in: versions, status, prio, by, note })}`;
  });
  return `{\n  "versions": ${JSON.stringify(ledger.versions)},\n  "items": {\n${lines.join(',\n')}\n  }\n}\n`;
}

export interface OurSource {
  /** All of src/ except the captures, joined. */
  text: string;
  /** Names we act on per surface. A surface that is not here cannot be judged statically. */
  handled: Record<string, ReadonlySet<string>>;
}

export function readOurSource(repoDir: string): OurSource {
  const src = join(repoDir, 'src');
  const read = (name: string): string => readFileSync(join(src, 'protocol', name), 'utf8');
  const text = files(src, '.ts').filter(f => !f.includes('captures')).map(f => readFileSync(f, 'utf8')).join('\n');
  return { text, handled: handledNames(text, read('event-decoder.ts'), read('interaction-encoder.ts')) };
}

export function handledNames(all: string, decoder: string, encoder: string): OurSource['handled'] {
  const names = (text: string, re: RegExp): Set<string> => new Set([...text.matchAll(re)].map(m => m[1]!));
  const changes = new Set([...names(decoder, /case '(\w+)':/g)].filter(n => Object.values(CHANGE_TYPES).includes(n)));
  return {
    handler: names(decoder, /case HANDLER_TYPES\.(\w+):/g).size
      ? new Set([...names(decoder, /case HANDLER_TYPES\.(\w+):/g)].map(n => (n === 'CallbackResponseProperties' ? n : `${n}Handler`)))
      : new Set(),
    change: changes,
    event: names(decoder, /case SESSION_EVENTS\.(\w+):/g),
    interaction: new Set([...names(encoder, /interactionName: '(\w+)'/g), ...names(all, /actionName: '(\w+)'/g)]),
    prop: new Set([
      ...names(all, /'([A-Z][\w.]*)' in changes/g), ...names(all, /\bchanges\.([A-Z]\w*)/g), ...names(all, /\bchanges\)?\['([A-Z][\w.]*)'\]/g),
    ]),
    type: new Set<string>(FIELD_TYPES),
    'enum.SystemAction': new Set(Object.keys(SystemAction)),
    'enum.PageType': new Set(Object.values(PAGE_TYPE_MAP)),
    'enum.FilterOperation': new Set(Object.keys(FilterOperation)),
  };
}

/** Everything wrong with the ledger, one line each. Empty: every known item is classified and true. */
export function checkLedger(ledger: Ledger, ours: OurSource): string[] {
  const problems: string[] = [];
  for (const [key, item] of Object.entries(ledger.items)) {
    const surface = surfaceOf(key);
    const name = key.slice(surface.length + 1);
    const fail = (why: string): void => { problems.push(`${key}: ${why}`); };
    if (!(surface in SURFACES)) { fail('unknown surface'); continue; }
    if (item.status === 'new') { fail('not classified yet (supported, partial, ignored or gap)'); continue; }
    const handled = ours.handled[surface]?.has(name);
    const handledBy = item.by !== undefined && ours.text.includes(item.by);
    if (item.by !== undefined && !handledBy) fail(`"by" text not found in src/: ${item.by}`);
    if (item.status === 'supported' && !handled && item.by === undefined) fail('marked supported, but src/ does not handle it (or say where with "by")');
    if ((item.status === 'gap' || item.status === 'ignored') && handled) fail(`marked ${item.status}, but src/ handles it now`);
    if ((item.status === 'ignored' || item.status === 'partial') && !item.note) fail(`${item.status} needs a note`);
    if (item.status === 'gap' && !item.prio) fail('gap needs a prio');
    if (item.in.length === 0 && !item.note) fail('in no scanned version: say in a note where it comes from');
  }
  for (const [surface, names] of Object.entries(ours.handled)) {
    for (const name of names) if (!(`${surface}:${name}` in ledger.items)) problems.push(`${surface}:${name}: src/ handles it, but the ledger does not have it`);
  }
  return problems;
}
