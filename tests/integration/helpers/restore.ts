import { expect } from 'vitest';
import { isErr } from '../../../src/core/result.js';
import type { DataService, FieldWriteResult } from '../../../src/services/data-service.js';

/**
 * Assert a restore write landed: status confirmed (BC echoed the original back) or unchanged
 * (the control already held it, so the test write never landed; BC echoes only a changed value,
 * decompiled LogicalControlObserver.BeforeGetChanges). A silent no-op (non-editable control,
 * SaveValueInteraction.InvokeCore returns early), a revert (BC echoed another value back) or an
 * unconfirmed write fails here instead of leaving the test value in the record.
 */
export function expectRestored(result: Pick<FieldWriteResult, 'fieldName' | 'status' | 'newValue'> | undefined, original: string): void {
  expect(result, 'restore produced no write result').toBeDefined();
  expect(
    result!.status === 'confirmed' || result!.status === 'unchanged',
    `restore of "${result!.fieldName}" to "${original}" did not land: status ${result!.status} (control holds "${result!.newValue}")`,
  ).toBe(true);
}

/** Write `original` back through DataService and assert it landed (see expectRestored). */
export async function restoreField(
  dataService: DataService,
  pageContextId: string,
  fieldName: string,
  original: string,
  options?: { sectionId?: string; bookmark?: string; rowIndex?: number },
): Promise<void> {
  const r = await dataService.writeField(pageContextId, fieldName, original, options);
  if (isErr(r)) throw new Error(`restore of "${fieldName}" to "${original}" failed: ${r.error.message}`);
  expectRestored(r.value, original);
}

/**
 * BC took the write: it echoed a value that is not the old one put back. That includes a value BC
 * completed or rounded (`adjusted`, where `success` is false) and one whose dialog is still open
 * (`awaitingDialog`), which the caller answers next. A silent no-op or a revert is false.
 */
export function valueLanded(r: Pick<FieldWriteResult, 'status' | 'echoed'>): boolean {
  return r.echoed === true && r.status !== 'reverted';
}
