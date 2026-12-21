// src/operations/lookup-select.ts
import { isErr, ok, err, type Result } from '../core/result.js';
import { StaleContextError, type BCError } from '../core/errors.js';
import type { LookupService, LookupSelectResult } from '../services/lookup-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { detectChangedSections, registerDialogs, extractValidationErrors, collectMessages, type ShownMessage, type OpenedDialog } from '../protocol/mutation-result.js';
import { classifyBusinessError, fieldMessages } from '../protocol/error-classifier.js';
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
  /** AL Message() texts the choice raised (Error/Fatal ones become an error instead). */
  messages: ShownMessage[];
  /**
   * True when BC echoed one of the chosen row's values for the field (status confirmed) and no
   * dialog is pending: the choice sets the field to that record's value, so a re-run converges.
   */
  replaySafe: boolean;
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

    // As bc_write_data: an Error ValidationResults or error dialog from the field's validation
    // fails the call (the value did not take); the rest is reported beside the field's status.
    const bizErr = classifyBusinessError(events, this.repo, input.keyBy);
    if (bizErr !== null) return err(bizErr);

    const ctx = this.repo.get(input.pageContextId);
    const changedSections = ctx ? detectChangedSections(ctx, events, input.keyBy) : [];
    const dialogsOpened = await registerDialogs(this.repo, input.pageContextId, events);
    return ok({
      ...chosen,
      changedSections,
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      validationWarnings: fieldMessages(extractValidationErrors(events).filter(v => v.Severity !== 'Error'), this.repo, input.keyBy),
      messages: collectMessages(events),
      replaySafe: chosen.status === 'confirmed' && dialogsOpened.length === 0,
    });
  }
}
