// src/protocol/page-context-store.ts
//
// Pure storage layer for page contexts: owns the `pages` Map and the
// formId → pageContextId index. Contains no event logic, no state reduction,
// and no BC protocol knowledge.
import { isLookupContext } from './lookup-context.js';
import type { PageContext } from './page-context.js';

export class PageContextStore {
  private readonly pages = new Map<string, PageContext>();
  private readonly formIdIndex = new Map<string, string>();  // formId -> pageContextId

  get(pageContextId: string): PageContext | undefined {
    return this.pages.get(pageContextId);
  }

  getByFormId(formId: string): PageContext | undefined {
    const id = this.formIdIndex.get(formId);
    return id ? this.pages.get(id) : undefined;
  }

  lookupPcId(formId: string): string | undefined {
    return this.formIdIndex.get(formId);
  }

  has(pageContextId: string): boolean {
    return this.pages.has(pageContextId);
  }

  set(pageContextId: string, page: PageContext): void {
    this.pages.set(pageContextId, page);
  }

  delete(pageContextId: string): boolean {
    return this.pages.delete(pageContextId);
  }

  /** Index a formId as belonging to the given pageContextId. */
  indexFormId(formId: string, pageContextId: string): void {
    this.formIdIndex.set(formId, pageContextId);
  }

  /** Remove a formId from the index (on page removal). */
  deindexFormId(formId: string): void {
    this.formIdIndex.delete(formId);
  }

  /** Remove all form IDs owned by the given page from the index, then delete the page. */
  removePage(pageContextId: string): void {
    const page = this.pages.get(pageContextId);
    if (page) {
      // Only drop entries still pointing at this page: a dialog registered as its own
      // page context re-indexes its formId, and closing the host must not orphan it.
      for (const fId of page.ownedFormIds) {
        if (this.formIdIndex.get(fId) === pageContextId) this.formIdIndex.delete(fId);
      }
    }
    this.pages.delete(pageContextId);
    // Its lookups (hidden for reuse, or left open under a dialog) belong to the page's fields.
    for (const id of this.lookupsOf(pageContextId)) this.removePage(id);
  }

  /** The lookup contexts a page's fields opened that are still kept. */
  lookupsOf(pageContextId: string): string[] {
    return [...this.pages.values()].filter(p => p.ownerPageContextId === pageContextId && isLookupContext(p.pageContextId)).map(p => p.pageContextId);
  }

  clear(): void {
    this.pages.clear();
    this.formIdIndex.clear();
  }

  /** The pages and dialogs a caller has open. Kept lookups are our bookkeeping, not theirs. */
  listPageContextIds(): string[] {
    return Array.from(this.pages.keys()).filter(id => !isLookupContext(id));
  }

  listPageContextSummaries(): Array<{ id: string; caption: string }> {
    return Array.from(this.pages.entries()).map(([id, ctx]) => ({
      id,
      caption: ctx.caption || `Page (${ctx.pageType})`,
    }));
  }

  get size(): number {
    return this.pages.size;
  }
}
