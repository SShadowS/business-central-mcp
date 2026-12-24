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
//   EditLogicalControlNewDisplayValueRequested` registers `StringValue` whenever the control is
//   editable, enabled and not in Overview mode, changed or not. So BC
//   can echo a value equal to the PREVIOUS one: it told the client to show the old value again
//   (the write did not take). Reported live as "echoed: true" with the previous employee number.
// - A cancelled set (`CancelSetValueException`) re-raises `ObjectValue` with the unchanged
//   value, so nothing is echoed.
// - A value with errors echoes the text typed (`ReceivedStringValue`) next to an Error
//   `ValidationResults`; bc_write_data fails the whole call on that error before this runs.

import type { FieldType } from './form-node.js';
import { isWireDate } from './row-mapping.js';

/**
 * - confirmed: BC echoed the written value (formatting aside).
 * - adjusted: BC stored a value other than the one written (e.g. a completed name, a rounded
 *   amount, or a format this module cannot match).
 * - reverted: BC echoed the field's previous value: the write did not take.
 * - unchanged: the field already held the value; BC had nothing to change (and echoes nothing).
 * - unconfirmed: BC raised no error and echoed nothing although the value differs from what the
 *   field held: as far as BC told us, the field still holds its previous value.
 * - awaitingDialog: the write opened a dialog that waits for an answer: an OnValidate confirm before
 *   the value was applied, or one the save raised after BC echoed it (a rename confirm). Whether the
 *   value lands and is saved depends on the answer (bc_respond_dialog).
 * - notSaved: the page holds the value, but BC saved nothing, because another field of the same
 *   record, or of a part BC saves first, still holds a rejected value (set by DataService, not by
 *   classifyWrite).
 * - notSent: refused before anything was sent (hidden, disabled, read-only, unknown name).
 */
export type WriteStatus = 'confirmed' | 'adjusted' | 'reverted' | 'unchanged' | 'unconfirmed' | 'awaitingDialog' | 'notSaved' | 'notSent';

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
  readonly status: Exclude<WriteStatus, 'notSent' | 'notSaved'>;
  /** The value the field holds after the call, as BC shows it ('' when empty); undefined when unknown. */
  readonly newValue?: string;
  /** The value the field held before the call, as BC showed it; undefined when unknown. */
  readonly previousValue?: string;
  /** Why the write is not a plain confirmation; absent for confirmed. */
  readonly message?: string;
}

/**
 * The value BC echoed for `controlPath` in `events` (the last PropertyChanged that carries
 * StringValue or ObjectValue wins, whole), or undefined when BC echoed nothing. `formIds[0]` is the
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
  let found: HeldValue | undefined;
  for (const e of events) {
    if (e.type !== 'PropertyChanged') continue;
    const pc = e as { type: string; formId: string; controlPath: string; refFormId?: string; changes: Record<string, unknown> };
    if (!formIds.includes(pc.formId) || pc.controlPath !== controlPath) continue;
    if (pc.refFormId !== undefined && pc.refFormId !== formIds[0]) continue;
    const c = pc.changes;
    const hasString = 'StringValue' in c;
    const hasObject = 'ObjectValue' in c;
    if (!hasString && !hasObject) continue;
    // The last echo wins whole: BC sends one change per control per change set, so values of
    // two events never belong together.
    found = {
      ...(hasString ? { stringValue: c.StringValue == null ? '' : String(c.StringValue) } : {}),
      ...(hasObject ? { objectValue: c.ObjectValue } : {}),
      ...(typeof c.HideValue === 'boolean' ? { hideValue: c.HideValue } : {}),
    };
  }
  return found;
}

/**
 * The status of one write. `previous` is the value the field held before the call (our copy of
 * BC's last report), `echo` what BC echoed in the call's answer (`echoedValue`).
 */
export function classifyWrite(
  requested: string,
  previous: HeldValue | undefined,
  echo: HeldValue | undefined,
  control: WrittenControl,
  opts: { dialogOpened?: boolean } = {},
): WriteOutcome {
  const previousValue = previous ? displayOf(previous, control) : undefined;
  // Before the echo: a dialog the save raised arrives with it, and nothing is saved until the answer.
  if (opts.dialogOpened) {
    const held = echo ? displayOf(echo, control) : previousValue;
    return {
      status: 'awaitingDialog',
      ...(held !== undefined ? { newValue: held } : {}),
      ...(previousValue !== undefined ? { previousValue } : {}),
      message: `Writing '${requested}' opened a dialog (see dialogsOpened), and BC has not finished the write. Answer it with bc_respond_dialog; whether the value is kept and saved depends on the answer. Read the field back afterwards.`,
    };
  }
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
  // No echo: BC did not change the value it last reported (LogicalControlObserver). Unchanged
  // needs a known previous value: an unknown one proves nothing.
  if (previous && sameValue(requested, previous, control)) {
    return { status: 'unchanged', newValue: previousValue ?? '', previousValue: previousValue ?? '' };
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
  if (v.stringValue === undefined && typeof o === 'string' && !isWireDate(o)) return o;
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
  const [x, y] = [displayOf(a, control), displayOf(b, control)];
  // Options and booleans compare ignoring case, as BC matches them; text as stored.
  return control.type === 'sec' || control.type === 'bc' ? fold(x) === fold(y) : x.trim() === y.trim();
}

/** Case-insensitive: for option captions, booleans and GUIDs (BC matches those ignoring case). */
const fold = (s: string) => s.trim().toLowerCase();

/**
 * Text as BC stores it: exact apart from surrounding whitespace, since a Text field keeps case
 * (an echo of "contoso" for "Contoso" is not a confirmation). A Code field upper-cases what is
 * typed, so an all-upper-case value BC holds matches the request upper-cased. Nothing on the wire
 * tells Code from Text (both are an `sc` with a MaximumStringLength), so a case-only change BC
 * ignored on a Text field that holds upper case reads as unchanged.
 */
function sameText(requested: string, shown: string): boolean {
  const r = requested.trim();
  const h = shown.trim();
  if (r === h) return true;
  return /\p{L}/u.test(h) && h === h.toUpperCase() && r.toUpperCase() === h;
}

/**
 * The value the caller asked for and a value BC holds are the same, formatting aside. The
 * comparison follows the control type, so a text "1,000" is not taken for the number 1000:
 * - every type: equal text apart from surrounding whitespace, or upper-cased when BC holds an
 *   upper-case value (Code fields);
 * - option: the caption or the ordinal the read output lists, against the option BC holds;
 * - boolean: true/false, yes/no, 1/0 or the item caption, against BC's typed value;
 * - decimal/integer/progress: the number (an integer exactly), read with '.' or ',' as the decimal separator;
 * - date/time: the date (day-month-year, month-day-year, or year-month-day with a 4-digit year
 *   first; 2- or 4-digit years; compact digits) and time of day.
 * A number or date that can be read two ways ("1,000" is 1000 or 1, "1.125" is 1.125 or 1125; "01-02-2026" is 1 Feb or
 * 2 Jan) matches only when the text equals BC's: BC reads it by its own locale, which may not be
 * what was meant. A date BC holds must be unambiguous too (its typed ObjectValue settles a display
 * that is not); a plain number may match either reading of BC's display ("1000" shown as "1,000").
 * BC shortcuts (`t`, `w`, `1501`, date formulas) are not interpreted.
 */
export function sameValue(requested: string, held: HeldValue, control: WrittenControl): boolean {
  const shown = displayOf(held, control);
  if (sameText(requested, shown)) return true;
  // A GUID shows in braces ({6C3F...}), however it was typed.
  const guid = (t: string) => /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i.exec(t.trim())?.[1]?.toLowerCase();
  const g = guid(requested);
  if (g !== undefined && g === guid(shown)) return true;
  switch (control.type) {
    case 'sec': return sameOption(requested, held, control);
    case 'bc': return sameBoolean(requested, held, control);
    case 'dc': case 'pc': return sameNumber(requested, held, shown);
    case 'i32c': case 'i64c': case 'byc': return sameInteger(requested, held, shown);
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
  // An emptied number field holds 0.
  const wanted = requested.trim() === '' ? [0] : numberCandidates(requested);
  const have = typeof held.objectValue === 'number' ? [held.objectValue] : numberCandidates(shown === '' ? '0' : shown);
  if (wanted.length !== 1) return false;
  const w = wanted[0]!;
  return have.some(h => Math.abs(w - h) <= 1e-9 * Math.max(1, Math.abs(w), Math.abs(h)));
}

/**
 * An integer has no rounding, so the tolerance of sameNumber would take a large one for its
 * neighbour. Past what a JS number holds exactly (BigInteger), the digits decide.
 */
function sameInteger(requested: string, held: HeldValue, shown: string): boolean {
  if (!sameNumber(requested, held, shown)) return false;
  const wanted = numberCandidates(requested)[0] ?? 0;
  if (!Number.isSafeInteger(wanted)) return requested.replace(/\D/g, '') === shown.replace(/\D/g, '');
  return (typeof held.objectValue === 'number' ? [held.objectValue] : numberCandidates(shown || '0')).includes(wanted);
}

/**
 * The numbers a typed amount can mean: '.' or ',' as the decimal separator, the other one (or a
 * space, apostrophe or no-break space) as a thousands separator that must group by three.
 * "1,000" -> [1000, 1]; "1.5" -> [1.5]; "0.125" -> [0.125] (no group starts with 0);
 * "1.234,56" -> [1234.56]. Empty or non-numeric -> [].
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
    if (groups.length > 1 && (!/^[1-9]\d{0,2}$/.test(groups[0]!) || groups.slice(1).some(g => !/^\d{3}$/.test(g)))) continue;
    const digits = groups.join('');
    if (!/^\d*$/.test(digits) || !/^\d*$/.test(frac) || (digits === '' && frac === '')) continue;
    const n = Number(`${sign}${digits || '0'}${frac ? `.${frac}` : ''}`);
    if (Number.isFinite(n)) out.add(n === 0 ? 0 : n);
  }
  return [...out];
}

/** A date as read from text: `twoDigitYear` when only the last two digits of the year were given. */
export interface DateReading { readonly y: number; readonly m: number; readonly d: number; readonly twoDigitYear: boolean }
interface DateTimeParts { readonly dates: readonly DateReading[]; readonly seconds?: number }

const readingKey = (r: DateReading) => `${r.twoDigitYear ? `~${r.y % 100}` : r.y}-${r.m}-${r.d}`;

function sameDateTime(requested: string, held: HeldValue, shown: string): boolean {
  const wanted = dateTimeCandidates(requested);
  if (!wanted) return false;
  const have = heldDateTime(held, shown);
  if (!have) return false;
  if (wanted.dates.length > 0 || have.dates.length > 0) {
    // Both must name one date: a request read two ways is not confirmed by whichever BC chose.
    if (new Set(wanted.dates.map(readingKey)).size !== 1 || have.dates.length !== 1) return false;
    const w = wanted.dates[0]!;
    const h = have.dates[0]!;
    if (w.m !== h.m || w.d !== h.d || (w.twoDigitYear || h.twoDigitYear ? w.y % 100 !== h.y % 100 : w.y !== h.y)) return false;
  }
  if (wanted.seconds !== undefined && have.seconds !== undefined) {
    // Compare to the minute unless both name seconds.
    const w = wanted.seconds, h = have.seconds;
    if (w % 60 === 0 || h % 60 === 0 ? Math.floor(w / 60) !== Math.floor(h / 60) : w !== h) return false;
  } else if (wanted.seconds !== undefined && wanted.seconds !== 0) {
    return false;
  }
  return true;
}

/**
 * The date and time BC holds. Its display can be read two ways ("02-01-2026"); the typed
 * ObjectValue settles it: an ISO string without an offset names the date; with one, or as
 * "/Date(ms)/", it is an instant, local midnight in the server's time zone, so the local date is
 * the UTC date or the day after. An empty display is an empty date, whatever the ObjectValue.
 */
function heldDateTime(held: HeldValue, shown: string): DateTimeParts | undefined {
  if (shown === '') return undefined;
  const o = held.objectValue;
  const instant = instantOf(o);
  const iso = typeof o === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(o) : null;
  const fromDisplay = dateTimeCandidates(shown);
  if (iso && (instant === undefined || !fromDisplay)) {
    const date: DateReading = { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]), twoDigitYear: false };
    const seconds = iso[4] !== undefined && /\d:\d/.test(shown) ? Number(iso[4]) * 3600 + Number(iso[5]) * 60 + Number(iso[6] ?? 0) : undefined;
    return { dates: [date], ...(seconds !== undefined ? { seconds } : {}) };
  }
  if (!fromDisplay) return undefined;
  if (instant !== undefined && fromDisplay.dates.length > 1) {
    // Local midnight is the UTC day or the day after; a time of day can also fall on the UTC day
    // before (UTC-minus zones).
    const t = instant;
    const near = [t, t + 86_400_000, ...(fromDisplay.seconds !== undefined ? [t - 86_400_000] : [])].map(x => new Date(x));
    const hit = (r: DateReading) => near.some(dt => dt.getUTCMonth() + 1 === r.m && dt.getUTCDate() === r.d
      && (r.twoDigitYear ? dt.getUTCFullYear() % 100 === r.y : dt.getUTCFullYear() === r.y));
    return { ...fromDisplay, dates: fromDisplay.dates.filter(hit) };
  }
  return fromDisplay;
}

/** The UTC milliseconds of a "/Date(ms)/" or an ISO value with an offset. */
function instantOf(o: unknown): number | undefined {
  if (typeof o !== 'string') return undefined;
  const ms = /^\/Date\((-?\d+)\)\/$/.exec(o);
  if (ms) return Number(ms[1]);
  const t = /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(o) ? Date.parse(o) : NaN;
  return Number.isNaN(t) ? undefined : t;
}

/**
 * The dates and time of day a typed date/time can mean, or undefined when it is not one. Every
 * reading is kept (day-month-year and month-day-year; year-month-day only with a 4-digit year
 * first), so callers can tell an ambiguous text from a plain one.
 */
export function dateTimeCandidates(text: string): DateTimeParts | undefined {
  const t = text.trim();
  if (t === '') return undefined;
  const m = /^(.*?)(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*([AaPp][Mm])?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(t);
  if (!m) return undefined;
  const datePart = m[1]!.trim();
  let seconds: number | undefined;
  if (m[2] !== undefined) {
    seconds = toSeconds(Number(m[2]), Number(m[3]), Number(m[4] ?? 0), m[5]);
    if (seconds === undefined) return undefined;
  }
  if (datePart === '') return seconds === undefined ? timeOnly(t) : { dates: [], seconds };
  const dates = dateCandidates(datePart);
  if (dates.length === 0) return seconds === undefined && /^\d{1,2}:\d{2}/.test(datePart) ? timeOnly(t) : undefined;
  return { dates, ...(seconds !== undefined ? { seconds } : {}) };
}

function toSeconds(h: number, min: number, sec: number, ampm?: string): number | undefined {
  const a = ampm?.toLowerCase();
  if (a === 'pm' && h < 12) h += 12;
  if (a === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59 || sec > 59) return undefined;
  return h * 3600 + min * 60 + sec;
}

function timeOnly(t: string): DateTimeParts | undefined {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*([AaPp][Mm])?$/.exec(t);
  if (!m) return undefined;
  const seconds = toSeconds(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), m[4]);
  return seconds === undefined ? undefined : { dates: [], seconds };
}

function dateCandidates(text: string): DateReading[] {
  const out = new Map<string, DateReading>();
  const add = (yText: string, mo: number, d: number) => {
    const twoDigitYear = yText.length <= 2;
    const y = Number(yText);
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn(twoDigitYear ? 2000 + y : y, mo)) return;
    const r = { y, m: mo, d, twoDigitYear };
    out.set(readingKey(r), r);
  };
  if (text.includes(':')) return []; // a time of day ("09:05:00"), not a date
  const parts = text.split(/[^\d]+/).filter(Boolean);
  if (parts.length === 3 && !/[a-z]/i.test(text)) {
    const [a, b, c] = parts as [string, string, string];
    if (a.length === 4) { add(a, Number(b), Number(c)); return [...out.values()]; }
    if (c.length === 4 || c.length <= 2) { add(c, Number(b), Number(a)); add(c, Number(a), Number(b)); }
    return [...out.values()];
  }
  if (parts.length === 1 && text === parts[0]) {
    const s = parts[0];
    if (s.length === 8) {
      add(s.slice(0, 4), Number(s.slice(4, 6)), Number(s.slice(6, 8)));
      add(s.slice(4, 8), Number(s.slice(2, 4)), Number(s.slice(0, 2)));
      add(s.slice(4, 8), Number(s.slice(0, 2)), Number(s.slice(2, 4)));
    } else if (s.length === 6) {
      add(s.slice(4, 6), Number(s.slice(2, 4)), Number(s.slice(0, 2)));
      add(s.slice(4, 6), Number(s.slice(0, 2)), Number(s.slice(2, 4)));
    }
  }
  return [...out.values()];
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * The status of choosing a lookup row: like `classifyWrite`, with the row's cell values as the
 * values asked for (BC sets the field from the record's related field, `NavLinkBinder.
 * UpdateLinkFromRecordWithoutLookupForm`, which is one of the row's columns, usually the code).
 * Confirmed when BC echoed one of them, reverted when it echoed the previous value and the row shows no such value, adjusted when
 * it echoed a value of none. Unconfirmed without an echo, also when the field already held one of
 * the row's values: BC echoes every choice it applies (`EditLogicalControlNewDisplayValueRequested`
 * registers StringValue, changed or not), so silence means the choice did not run. A dialog comes
 * first: whether the value stays depends on the answer.
 * Known gap: a lookup does not name the column it fills the field from. A related field the lookup
 * does not show reads adjusted on a correct choice (reverted when the field already held that value), and a value that equals another column's reads
 * confirmed.
 */
export function classifyChoice(
  rowValues: readonly string[],
  previous: HeldValue | undefined,
  echo: HeldValue | undefined,
  control: WrittenControl,
  opts: { dialogOpened?: boolean } = {},
): WriteOutcome {
  const previousValue = previous ? displayOf(previous, control) : undefined;
  const values = { ...(previousValue !== undefined ? { previousValue } : {}) };
  if (opts.dialogOpened) {
    const held = echo ? displayOf(echo, control) : previousValue;
    return { status: 'awaitingDialog', ...(held !== undefined ? { newValue: held } : {}), ...values, message: 'Choosing the row opened a dialog (see dialogsOpened), and BC has not finished the choice. Answer it with bc_respond_dialog, then read the field back: whether the value is kept depends on the answer.' };
  }
  if (echo) {
    const newValue = displayOf(echo, control);
    const outcomes = rowValues.map(v => classifyWrite(v, previous, echo, control));
    if (outcomes.some(o => o.status === 'confirmed')) return { status: 'confirmed', newValue, ...values };
    if (outcomes.some(o => o.status === 'reverted') || (rowValues.length === 0 && previous && sameHeld(echo, previous, control))) {
      return { status: 'reverted', newValue, ...values, message: `The field still holds '${newValue}', which is none of the values the lookup shows for the chosen row. Either the page's validation (OnValidate) put it back, or it is the row's own value in a column the lookup does not show. Compare it with the row you chose.` };
    }
    return { status: 'adjusted', newValue, ...values, message: `BC set the field to '${newValue}', which is none of the values the lookup shows for the chosen row. Either the page's validation replaced it, or the lookup does not show the column the field is filled from. Check that this is the value you meant.` };
  }
  const held = previousValue === undefined ? 'its previous value' : previousValue === '' ? 'its previous value (empty)' : `'${previousValue}'`;
  return {
    status: 'unconfirmed',
    ...(previousValue !== undefined ? { newValue: previousValue } : {}),
    ...values,
    message: `BC closed the lookup without an error but did not report a new value for the field, so the choice is not confirmed: as far as BC told us, the field still holds ${held}. Read the field back to check.`,
  };
}
