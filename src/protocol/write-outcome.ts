// src/protocol/write-outcome.ts
//
// What a SaveValue did to the field, from BC's answer: the value BC holds before the write
// (our state), the value BC echoed (PropertyChanged on the written control), and the value
// the caller asked for. Pure: no session, no repo.
//
// How BC echoes (decompiled BC 28.0 Microsoft.Dynamics.Framework.UI):
// - `LogicalControlObserver.BeforeGetChanges` compares the control's value with the value it
//   last reported and registers `StringValue` / `ObjectValue` only when it differs. A write
//   that changes the value is echoed with the new value; rewriting the current value is not.
// - `EditLogicalControl.SetObjectValue`: when validation replaces the value
//   (`ValidationValueChangedException`, e.g. AL OnValidate assigns another value), the control
//   calls `RequestNewDisplayValue`, and `EditLogicalControlObserver.
//   EditLogicalControlNewDisplayValueRequested` registers `StringValue` unconditionally. So BC
//   can echo a value equal to the PREVIOUS one: it told the client to show the old value again
//   (the write did not take). Reported live as "echoed: true" with the previous employee number.
// - A cancelled set (`CancelSetValueException`) re-raises `ObjectValue` with the unchanged
//   value, so nothing is echoed.
// - A value with errors echoes the text typed (`ReceivedStringValue`) next to an Error
//   `ValidationResults`; bc_write_data fails the whole call on that error before this runs.

import type { FieldType } from './form-node.js';

/**
 * - confirmed: BC echoed the written value (formatting aside).
 * - adjusted: BC stored a value other than the one written (e.g. a completed name, a rounded
 *   amount, or a format this module cannot match).
 * - reverted: BC echoed the field's previous value: the write did not take.
 * - unchanged: the field already held the value; BC had nothing to change (and echoes nothing).
 * - unconfirmed: BC raised no error and echoed nothing although the value differs from what the
 *   field held: as far as BC told us, the field still holds its previous value.
 * - notSent: refused before anything was sent (hidden, disabled, read-only, unknown name).
 */
export type WriteStatus = 'confirmed' | 'adjusted' | 'reverted' | 'unchanged' | 'unconfirmed' | 'notSent';

/** Statuses where the field holds the value the caller asked for. */
export function isSuccessfulWrite(status: WriteStatus): boolean {
  return status === 'confirmed' || status === 'unchanged';
}

/** A value as BC sends it: display string and typed value (either may be missing). */
export interface HeldValue {
  readonly stringValue?: string;
  readonly objectValue?: unknown;
  /** AL HideValue: the display string is blank, the typed value is the stored one. */
  readonly hideValue?: boolean;
}

/** What the comparison needs to know about the control. */
export interface WrittenControl {
  /** Wire control type (`sc`, `dc`, `bc`, `dtc`, `i32c`, `sec`, ...); undefined when unknown. */
  readonly type?: FieldType | string;
  readonly options?: ReadonlyArray<{ readonly text: string; readonly value: string }>;
}

export interface WriteOutcome {
  readonly status: Exclude<WriteStatus, 'notSent'>;
  /** The value the field holds after the call, as BC shows it ('' when empty); undefined when unknown. */
  readonly newValue?: string;
  /** The value the field held before the call, as BC showed it; undefined when unknown. */
  readonly previousValue?: string;
  /** Why the write is not a plain confirmation; absent for confirmed. */
  readonly message?: string;
}

/**
 * The value BC echoed for `controlPath` in `events` (the last PropertyChanged that carries
 * StringValue or ObjectValue wins), or undefined when BC echoed nothing. `formIds[0]` is the
 * form written; the others (the page's root) may carry its echo: a line cell echo arrives
 * under the page's ROOT formId with the subpage-relative `{repeater}/cr/c[N]` path (verified
 * live, cronus29). Such a change names the form its control belongs to in
 * `ControlReference.formId` (`refFormId`, live cronus28 page 42: formId root, refFormId lines),
 * so a change that names another form is not this write's echo, even on the same path (a
 * header field `server:c[1]` beside a subpage field `server:c[1]`). Without `refFormId` the
 * formId decides.
 */
export function echoedValue(
  events: ReadonlyArray<{ type: string }>,
  formIds: readonly string[],
  controlPath: string,
): HeldValue | undefined {
  let found: { stringValue?: string; objectValue?: unknown; hideValue?: boolean } | undefined;
  for (const e of events) {
    if (e.type !== 'PropertyChanged') continue;
    const pc = e as { type: string; formId: string; controlPath: string; refFormId?: string; changes: Record<string, unknown> };
    if (!formIds.includes(pc.formId) || pc.controlPath !== controlPath) continue;
    if (pc.refFormId !== undefined && pc.refFormId !== formIds[0]) continue;
    const c = pc.changes;
    const hasString = 'StringValue' in c;
    const hasObject = 'ObjectValue' in c;
    if (!hasString && !hasObject) continue;
    found = { ...found };
    if (hasString) found.stringValue = c.StringValue == null ? '' : String(c.StringValue);
    if (hasObject) found.objectValue = c.ObjectValue;
    if (typeof c.HideValue === 'boolean') found.hideValue = c.HideValue;
  }
  return found;
}

/**
 * The status of one write. `previous` is the value the field held before the call (our copy of
 * BC's last report), `echo` what BC echoed in the call's answer (`echoedValue`).
 */
export function classifyWrite(requested: string, previous: HeldValue | undefined, echo: HeldValue | undefined, control: WrittenControl): WriteOutcome {
  const previousValue = previous ? displayOf(previous, control) : undefined;
  if (echo) {
    const newValue = displayOf(echo, control);
    if (sameValue(requested, echo, control)) return { status: 'confirmed', newValue, ...(previousValue !== undefined ? { previousValue } : {}) };
    // BC told the client to show the old value again: OnValidate put it back. Only meaningful
    // when the caller asked for something else (otherwise the echo would be a confirmation).
    if (previous && sameHeld(echo, previous, control) && !sameValue(requested, previous, control)) {
      return {
        status: 'reverted',
        newValue,
        previousValue,
        message: `BC put the previous value '${newValue}' back instead of '${requested}': the write did not take. The page's validation (OnValidate) refused or replaced it without an error.`,
      };
    }
    return {
      status: 'adjusted',
      newValue,
      ...(previousValue !== undefined ? { previousValue } : {}),
      message: `BC stored '${newValue}', not '${requested}'. It completed, converted or replaced the value; check that this is the value you meant.`,
    };
  }
  // No echo: BC did not change the value it last reported (LogicalControlObserver).
  if (sameValue(requested, previous ?? {}, control)) {
    return { status: 'unchanged', newValue: previousValue ?? '', ...(previousValue !== undefined ? { previousValue } : {}) };
  }
  const held = previousValue === undefined ? 'its previous value' : previousValue === '' ? 'its previous value (empty)' : `'${previousValue}'`;
  return {
    status: 'unconfirmed',
    ...(previousValue !== undefined ? { newValue: previousValue, previousValue } : {}),
    message: `BC raised no error but did not report a new value for the field, so the write is not confirmed: as far as BC told us, the field still holds ${held}. BC reports every value it changes, so the value most likely did not take; read the field back to check.`,
  };
}

/** The value as the page shows it ('' when empty). A hidden value (AL HideValue) shows blank. */
function displayOf(v: HeldValue, control: WrittenControl): string {
  if (typeof v.stringValue === 'string' && v.stringValue !== '') return v.stringValue;
  if (v.hideValue) return '';
  const o = v.objectValue;
  if (typeof o === 'boolean') return optionTextFor(control, o ? 'True' : 'False') ?? (o ? 'Yes' : 'No');
  if (control.type === 'sec' && (typeof o === 'number' || typeof o === 'string')) return optionTextFor(control, String(o)) ?? String(o);
  if (typeof o === 'number') return String(o);
  return v.stringValue ?? '';
}

function optionTextFor(control: WrittenControl, value: string): string | undefined {
  return control.options?.find(o => o.value.toLowerCase() === value.toLowerCase())?.text;
}

/** Two values BC reported for the same control are the same (BC formats both the same way). */
function sameHeld(a: HeldValue, b: HeldValue, control: WrittenControl): boolean {
  if (typeof a.objectValue === typeof b.objectValue && a.objectValue !== undefined && a.objectValue !== null
    && (typeof a.objectValue !== 'object')) {
    return a.objectValue === b.objectValue;
  }
  return fold(displayOf(a, control)) === fold(displayOf(b, control));
}

const fold = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The value the caller asked for and a value BC holds are the same, formatting aside. The
 * comparison follows the control type, so a text "1,000" is not taken for the number 1000:
 * - every type: equal text, ignoring case and surrounding/repeated whitespace (Code fields are
 *   upper-cased by BC);
 * - option: the caption or the ordinal the read output lists, against the option BC holds;
 * - boolean: true/false, yes/no, 1/0 or the item caption, against BC's typed value;
 * - decimal/integer/progress: the number, read with either '.' or ',' as the decimal separator;
 * - date/time: the date (day-month-year, month-day-year or year-month-day, 2- or 4-digit
 *   year, compact digits) and time of day.
 */
export function sameValue(requested: string, held: HeldValue, control: WrittenControl): boolean {
  const shown = displayOf(held, control);
  if (fold(requested) === fold(shown)) return true;
  // A GUID shows in braces ({6C3F...}), however it was typed.
  const guid = (t: string) => /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i.exec(t.trim())?.[1]?.toLowerCase();
  const g = guid(requested);
  if (g !== undefined && g === guid(shown)) return true;
  switch (control.type) {
    case 'sec': return sameOption(requested, held, control);
    case 'bc': return sameBoolean(requested, held, control);
    case 'dc': case 'i32c': case 'pc': return sameNumber(requested, held, shown);
    case 'dtc': return sameDateTime(requested, held, shown);
    default: return false;
  }
}

function sameOption(requested: string, held: HeldValue, control: WrittenControl): boolean {
  const options = control.options ?? [];
  if (options.length === 0) return false;
  const typed = fold(requested);
  // BC takes the first caption match (SelectionControl.FindString); an ordinal names its option.
  const wanted = options.find(o => fold(o.text) === typed) ?? options.find(o => o.value === requested.trim());
  if (!wanted) return false;
  const o = held.objectValue;
  if (typeof o === 'number' || (typeof o === 'string' && o !== '')) return String(o) === wanted.value;
  const shown = fold(displayOf(held, control));
  return options.find(opt => fold(opt.text) === shown) === wanted;
}

const TRUE_WORDS = new Set(['true', 'yes', '1']);
const FALSE_WORDS = new Set(['false', 'no', '0']);

function sameBoolean(requested: string, held: HeldValue, control: WrittenControl): boolean {
  const typed = fold(requested);
  let wanted: boolean | undefined = TRUE_WORDS.has(typed) ? true : FALSE_WORDS.has(typed) ? false : undefined;
  if (wanted === undefined) {
    const item = control.options?.find(o => fold(o.text) === typed);
    if (item) wanted = item.value.toLowerCase() === 'true';
  }
  if (wanted === undefined) return false;
  if (typeof held.objectValue === 'boolean') return held.objectValue === wanted;
  const shown = fold(held.stringValue ?? '');
  const item = control.options?.find(o => fold(o.text) === shown);
  if (item) return (item.value.toLowerCase() === 'true') === wanted;
  return false;
}

function sameNumber(requested: string, held: HeldValue, shown: string): boolean {
  const wanted = numberCandidates(requested);
  if (wanted.length === 0) return false;
  const have = typeof held.objectValue === 'number' ? [held.objectValue] : numberCandidates(shown === '' ? '0' : shown);
  return wanted.some(w => have.some(h => Math.abs(w - h) <= 1e-9 * Math.max(1, Math.abs(w), Math.abs(h))));
}

/**
 * The numbers a typed amount can mean: '.' or ',' as the decimal separator, the other one (or a
 * space, apostrophe or no-break space) as a thousands separator that must group by three.
 * "1,000" -> [1000, 1]; "1.5" -> [1.5]; "1.234,56" -> [1234.56]. Empty or non-numeric -> [].
 */
export function numberCandidates(text: string): number[] {
  let t = text.replace(/[\s\u00a0\u202f']/g, '');
  let sign = '';
  if (/^[-+]/.test(t)) { sign = t[0] === '-' ? '-' : ''; t = t.slice(1); }
  else if (/-$/.test(t)) { sign = '-'; t = t.slice(0, -1); }
  if (!/^[\d.,]+$/.test(t) || !/\d/.test(t)) return [];
  const out = new Set<number>();
  for (const dec of ['.', ','] as const) {
    const group = dec === '.' ? ',' : '.';
    const parts = t.split(dec);
    if (parts.length > 2) continue;
    const [intPart = '', frac = ''] = parts;
    if (frac.includes(group)) continue;
    const groups = intPart.split(group);
    if (groups.length > 1 && (!/^\d{1,3}$/.test(groups[0]!) || groups.slice(1).some(g => !/^\d{3}$/.test(g)))) continue;
    const digits = groups.join('');
    if (!/^\d*$/.test(digits) || !/^\d*$/.test(frac) || (digits === '' && frac === '')) continue;
    const n = Number(`${sign}${digits || '0'}${frac ? `.${frac}` : ''}`);
    if (Number.isFinite(n)) out.add(n === 0 ? 0 : n);
  }
  return [...out];
}

interface DateTimeParts { readonly dates: readonly string[]; readonly seconds?: number }

function sameDateTime(requested: string, held: HeldValue, shown: string): boolean {
  const wanted = dateTimeCandidates(requested);
  if (!wanted) return false;
  // An ISO ObjectValue names the date exactly; a "/Date(ms)/" one is an instant whose local
  // date depends on the server's time zone, so the display string is used for it.
  const iso = typeof held.objectValue === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(held.objectValue) : null;
  const have: DateTimeParts | undefined = iso
    ? { dates: [`${iso[1]}-${iso[2]}-${iso[3]}`], ...(iso[4] !== undefined && /[\d]:\d/.test(shown) ? { seconds: Number(iso[4]) * 3600 + Number(iso[5]) * 60 + Number(iso[6] ?? 0) } : {}) }
    : dateTimeCandidates(shown);
  if (!have) return false;
  if (wanted.dates.length > 0 || have.dates.length > 0) {
    if (!wanted.dates.some(d => have.dates.includes(d))) return false;
  }
  if (wanted.seconds !== undefined && have.seconds !== undefined) {
    // Compare to the minute unless both name seconds.
    const w = wanted.seconds, h = have.seconds;
    if (w % 60 === 0 || h % 60 === 0 ? Math.floor(w / 60) !== Math.floor(h / 60) : w !== h) return false;
  } else if (wanted.seconds !== undefined && wanted.seconds !== 0) {
    return false;
  }
  return wanted.dates.length > 0 || wanted.seconds !== undefined;
}

/**
 * The dates (YYYY-MM-DD) and time of day a typed date/time can mean, or undefined when it is not
 * one. Day-month-year, month-day-year and year-month-day orders are all kept, a 2-digit year
 * as 19xx and 20xx, so the match is lenient on order and century, never on digits.
 */
export function dateTimeCandidates(text: string): DateTimeParts | undefined {
  const t = text.trim();
  if (t === '') return undefined;
  const m = /^(.*?)(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*([AaPp][Mm])?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(t);
  if (!m) return undefined;
  const datePart = m[1]!.trim();
  let seconds: number | undefined;
  if (m[2] !== undefined) {
    let h = Number(m[2]);
    const ampm = m[5]?.toLowerCase();
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    if (h > 23 || Number(m[3]) > 59 || Number(m[4] ?? 0) > 59) return undefined;
    seconds = h * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0);
  }
  if (datePart === '') {
    // A time on its own ("10:30"): the regex needs a leading separator, so retry as time only.
    return seconds === undefined ? timeOnly(t) : { dates: [], seconds };
  }
  const dates = dateCandidates(datePart);
  if (dates.length === 0) return seconds === undefined && /^\d{1,2}:\d{2}/.test(datePart) ? timeOnly(t) : undefined;
  return { dates, ...(seconds !== undefined ? { seconds } : {}) };
}

function timeOnly(t: string): DateTimeParts | undefined {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*([AaPp][Mm])?$/.exec(t);
  if (!m) return undefined;
  let h = Number(m[1]);
  const ampm = m[4]?.toLowerCase();
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  if (h > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) return undefined;
  return { dates: [], seconds: h * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) };
}

function dateCandidates(text: string): string[] {
  const out = new Set<string>();
  const add = (y: number, mo: number, d: number) => {
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return;
    out.add(`${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
  };
  const years = (y: string): number[] => (y.length <= 2 ? [1900 + Number(y), 2000 + Number(y)] : [Number(y)]);
  if (text.includes(':')) return []; // a time of day ("09:05:00"), not a date
  const parts = text.split(/[^\d]+/).filter(Boolean);
  if (parts.length === 3 && !/[a-z]/i.test(text)) {
    const [a, b, c] = parts as [string, string, string];
    if (a.length === 4) { add(Number(a), Number(b), Number(c)); return [...out]; }
    if (c.length === 4 || c.length <= 2) {
      for (const y of years(c)) { add(y, Number(b), Number(a)); add(y, Number(a), Number(b)); }
    }
    if (a.length <= 2 && c.length <= 2) for (const y of years(a)) add(y, Number(b), Number(c));
    return [...out];
  }
  if (parts.length === 1 && text === parts[0]) {
    const s = parts[0];
    if (s.length === 8) {
      add(Number(s.slice(0, 4)), Number(s.slice(4, 6)), Number(s.slice(6, 8)));
      add(Number(s.slice(4, 8)), Number(s.slice(2, 4)), Number(s.slice(0, 2)));
      add(Number(s.slice(4, 8)), Number(s.slice(0, 2)), Number(s.slice(2, 4)));
    } else if (s.length === 6) {
      for (const y of years(s.slice(4, 6))) { add(y, Number(s.slice(2, 4)), Number(s.slice(0, 2))); add(y, Number(s.slice(0, 2)), Number(s.slice(2, 4))); }
      for (const y of years(s.slice(0, 2))) add(y, Number(s.slice(2, 4)), Number(s.slice(4, 6)));
    }
  }
  return [...out];
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
