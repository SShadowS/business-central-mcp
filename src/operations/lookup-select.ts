// src/operations/lookup-select.ts
import { isErr, ok, err, type Result } from '../core/result.js';
import { StaleContextError, type BCError } from '../core/errors.js';
import type { LookupService, LookupSelectResult } from '../services/lookup-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { detectChangedSections, registerDialogs, extractValidationErrors, type OpenedDialog } from '../protocol/mutation-result.js';
import { fieldMessages } from '../protocol/error-classifier.js';
import type { KeyBy } from '../protocol/form-views.js';

export interface LookupSelectInput {
  pageContextId: string;
  field: string;
  bookmark: string;
  search?: string;
  /** Opt-in staleness guard: the page's stateVersion from the last read (see bc_write_data). */
  expectedStateVersion?: number;
  /** Name space of `field`: the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

export interface LookupSelectOutput extends Omit<LookupSelectResult, 'events' | 'controlPath'> {
  changedSections: string[];
  /** Dialogs the choice opened (e.g. an OnValidate confirm), each with its own pageContextId. */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /** Warning/Info ValidationResults BC raised for the value; an Error one fails the call instead. */
  validationWarnings: ReturnType<typeof fieldMessages>;
  /** Always false: OnValidate and OnAfterLookup run on every choice, also of the row the field already holds. */
  replaySafe: false;
}

export class LookupSelectOperation {
  constructor(
    private readonly lookupService: LookupService,
    private readonly repo: PageContextRepository,
  ) {}

  async execute(input: LookupSelectInput): Promise<Result<LookupSelectOutput, BCError>> {
    if (input.expectedStateVersion !== undefined) {
      const ctx = this.repo.get(input.pageContextId);
      if (ctx && ctx.generation !== input.expectedStateVersion) {
        return err(new StaleContextError(input.expectedStateVersion, ctx.generation, { pageContextId: input.pageContextId }));
      }
    }

    const result = await this.lookupService.select(input.pageContextId, input.field, input.bookmark, { search: input.search, keyBy: input.keyBy });
    if (isErr(result)) return result;
    const { events, controlPath: _path, ...chosen } = result.value;

    const ctx = this.repo.get(input.pageContextId);
    const changedSections = ctx ? detectChangedSections(ctx, events, input.keyBy) : [];
    const dialogsOpened = await registerDialogs(this.repo, input.pageContextId, events);
    return ok({
      ...chosen,
      changedSections,
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      validationWarnings: fieldMessages(extractValidationErrors(events).filter(v => v.Severity !== 'Error'), this.repo, input.keyBy),
      // Choosing the same row again is no no-op: BC marks the field dirty whatever it held
      // (`RequestNewDisplayValue(value, isDirty: true)`), and OnAfterLookup runs on every choice.
      replaySafe: false,
    });
  }
}
