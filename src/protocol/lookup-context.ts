// src/protocol/lookup-context.ts
//
// A lookup form BC opened for a field, kept as a page context of its own. Most are gone when the
// call ends. Two kinds outlive it: a lookup BC hid to use again (its next opening may send no
// rows, so ours must stay current), and one left open under a dialog the choice raised.

import type { BCEvent } from './types.js';
import { formClosed } from './replay-safety.js';

const PREFIX = 'session:lookup:';

export const lookupContextId = (formId: string): string => `${PREFIX}${formId}`;
export const isLookupContext = (pageContextId: string): boolean => pageContextId.startsWith(PREFIX);

/**
 * BC hid the form (`State` 3, `ClientLogicalFormState.Hidden`; `LogicalFormSerializer.
 * CalculateClientFormState`) instead of closing it, as it does with a lookup it caches for reuse
 * (`LookupCachePattern`: `CanBeReused`). `LogicalFormObserver` reports it on the `server:` path.
 */
export function formHidden(events: readonly BCEvent[], formId: string): boolean {
  return !formClosed(events, formId)
    && events.some(e => e.type === 'PropertyChanged' && e.formId === formId && e.controlPath === 'server:' && e.changes['State'] === 3);
}

/** The lookup is off the screen: closed, or hidden for reuse. */
export const lookupDismissed = (events: readonly BCEvent[], formId: string): boolean => formClosed(events, formId) || formHidden(events, formId);

/**
 * BC answered Lookup with a form that is already closed again: `State` 0 in the `LookupFormReady`,
 * with the controls but no rows (live BC Online 29), or in a change of the same answer.
 */
export function openedClosed(controlTree: unknown, events: readonly BCEvent[], formId: string): boolean {
  return (typeof controlTree === 'object' && controlTree !== null && (controlTree as { State?: unknown }).State === 0) || formClosed(events, formId);
}

/**
 * A `LookupFormReady` for a lookup BC reuses: `{ t, ServerId, Query, PageType }` (live) without the controls, since
 * the client is expected to still have the form.
 */
export function isReusedLookup(controlTree: unknown): boolean {
  return typeof controlTree === 'object' && controlTree !== null && !Array.isArray((controlTree as { Children?: unknown }).Children);
}
