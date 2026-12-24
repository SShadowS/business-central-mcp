// npm run coverage -- scan --bc <decompiled dir> --version <x.y>   add a BC version to the ledger
// npm run coverage -- check                                       same check as the unit test
// npm run coverage -- report                                      gaps by priority, as markdown
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkLedger, extract, formatLedger, mergeScan, readOurSource, type Ledger } from './coverage-lib.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const ledgerFile = join(repo, 'scripts', 'coverage-ledger.json');
const { values, positionals } = parseArgs({ allowPositionals: true, options: { bc: { type: 'string' }, version: { type: 'string' } } });
const ledger: Ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) as Ledger : { versions: [], items: {} };

const list = (title: string, keys: string[], detail?: Map<string, string>): void => {
  console.log(`${title}: ${keys.length}`);
  for (const k of keys) console.log(`  ${k}${detail?.get(k) ? ` (${detail.get(k)})` : ''}`);
};

switch (positionals[0]) {
  case 'scan': {
    if (!values.bc || !values.version) throw new Error('usage: scan --bc <decompiled dir> --version <x.y>');
    const scan = extract(values.bc);
    if (scan.items.size === 0) throw new Error(`no BC assemblies found in ${values.bc}`);
    const merged = mergeScan(ledger, values.version, scan);
    writeFileSync(ledgerFile, formatLedger(merged.ledger));
    list('new', merged.added, scan.items);
    list(`in an earlier scan, not in ${values.version}`, merged.gone);
    if (scan.missingAssemblies.length) console.log(`assemblies missing: ${scan.missingAssemblies.join(', ')}\n  so removals are not judged for: ${merged.notScanned.join(', ')}`);
    break;
  }
  case 'check': {
    const problems = checkLedger(ledger, readOurSource(repo));
    list('problems', problems);
    process.exitCode = problems.length ? 1 : 0;
    break;
  }
  case 'report': {
    for (const prio of [1, 2, 3]) {
      console.log(`\n## Priority ${prio}\n`);
      for (const [key, i] of Object.entries(ledger.items)) if (i.status === 'gap' && i.prio === prio) console.log(`- \`${key}\`${i.note ? `: ${i.note}` : ''}`);
    }
    break;
  }
  default:
    throw new Error('usage: npm run coverage -- scan|check|report');
}
