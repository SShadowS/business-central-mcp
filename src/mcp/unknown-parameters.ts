// The published input schemas say additionalProperties: false, but zod's z.object drops a key it
// does not know. So a Delete with `bookMark` ran on whatever row was current, and a read with
// `filter` returned every row (live, BC Online 29.2). Checked in one place, for every schema.
import type { z } from 'zod';

interface Def {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  in?: z.ZodType;
  options?: z.ZodType[];
}
const defOf = (schema: z.ZodType): Def => (schema as unknown as { def: Def }).def;

/** Through optional, default, nullable and transforms to the schema that takes the input. */
function unwrapped(schema: z.ZodType): Def {
  let def = defOf(schema);
  for (let inner = def.innerType ?? def.in; inner; inner = def.innerType ?? def.in) def = defOf(inner);
  return def;
}

/**
 * The input's keys that `schema` does not name, nested objects and lists of objects included, as one
 * message; undefined when there are none. A free-form record (`fields`, an API action's `parameters`)
 * takes any key.
 */
export function unknownParameters(schema: z.ZodType, input: unknown): string | undefined {
  const found: string[] = [];
  const visit = (s: z.ZodType, value: unknown, path: string): void => {
    const def = unwrapped(s);
    if (def.type === 'array' && Array.isArray(value)) {
      value.forEach((v, i) => visit(def.element!, v, `${path}[${i}]`));
    } else if (def.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const accepted = Object.keys(def.shape!);
      for (const [key, v] of Object.entries(value)) {
        const at = path ? `${path}.${key}` : key;
        if (Object.hasOwn(def.shape!, key)) visit(def.shape![key]!, v, at);
        else found.push(describe(at, key, accepted, path));
      }
    }
  };
  visit(schema, input, '');
  return found.length > 0 ? `${found.join(' ')} Nothing was sent.` : undefined;
}

function describe(at: string, key: string, accepted: string[], parent: string): string {
  const near = closest(key, accepted);
  const names = accepted.length > 0 ? `Accepted${parent ? ` in ${parent}` : ''}: ${accepted.join(', ')}.` : 'This tool takes no parameters.';
  return `Unknown parameter "${at}".${near ? ` Did you mean "${near}"?` : ''} ${names}`;
}

/** The accepted name that is the key but for case, separators or a few letters. */
function closest(key: string, accepted: string[]): string | undefined {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = plain(key);
  const [best] = accepted.map(name => ({ name, d: distance(want, plain(name)) })).sort((a, b) => a.d - b.d);
  return best && best.d <= Math.max(1, Math.floor(want.length / 4)) ? best.name : undefined;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}
