// src/operations/lookup.ts
import type { Result } from '../core/result.js';
import type { ProtocolError } from '../core/errors.js';
import type { LookupService, LookupResult } from '../services/lookup-service.js';
import type { KeyBy } from '../protocol/form-views.js';

export interface LookupInput {
  pageContextId: string;
  field: string;
  search?: string;
  maxRows?: number;
  /** Name space of `field`: the caption (default) or the AL control name. Row cells are always keyed by column caption. */
  keyBy?: KeyBy;
}

export type LookupOutput = LookupResult;

export class LookupOperation {
  constructor(private readonly lookupService: LookupService) {}

  async execute(input: LookupInput): Promise<Result<LookupOutput, ProtocolError>> {
    return this.lookupService.lookup(input.pageContextId, input.field, {
      search: input.search,
      maxRows: input.maxRows,
      keyBy: input.keyBy,
    });
  }
}
