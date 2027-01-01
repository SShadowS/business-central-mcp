// src/protocol/page-context-repo.ts
//
// FACADE — composes PageContextStore (storage), PageEventRouter (routing),
// and FormStateReducer (state reduction) behind the original public API.
// All consumers depend only on this class; the three sub-units are internal.
//
// See CQRS split notes:
//   page-context-store.ts  — Maps + formId index
//   page-event-router.ts   — routing decisions (pure, no mutation)
//   form-state-reducer.ts  — FormState reduction (wraps FormProjection)
import type { BCEvent } from './types.js';
import type { PageContext } from './page-context.js';
import type { FormState } from './form-state.js';
import { SectionResolver, type SectionDescriptor } from './section-resolver.js';
import { buildFormTree } from './form-tree-builder.js';
import { isLogicalFormNode, isFormHostNode, type FormNode, type FormHostNode } from './form-node.js';
import { buildPathIndex, replaceNode } from './form-tree-mutator.js';
import { repeaters as treeRepeaters } from './form-views.js';
import { walkTree } from './form-tree-walk.js';
import { isFilterSubForm } from './report-filters.js';
import { PageContextStore } from './page-context-store.js';
import { PageEventRouter } from './page-event-router.js';
import { FormStateReducer } from './form-state-reducer.js';

/**
 * Descriptor for a child form discovered inside a parent form's control tree
 * (via fhc -> lf nodes). Used by `PageContextRepository.registerDiscoveredChildForm`
 * to create a separate FormState for the child form.
 */
export interface DiscoveredChildForm {
  readonly serverId: string;       // lf node's ServerId (used as formId)
  readonly caption: string;
  readonly controlTree: unknown;   // raw lf node, built into a FormState separately
  readonly isSubForm: boolean;     // true for lines subpages
  readonly isPart: boolean;        // true for factboxes and parts
}

/** Build a FormNode tree from a raw control tree, returning null if the input is absent or lacks the lf wrapper. */
function tryBuildFormTree(raw: unknown): FormNode | null {
  if (!raw || typeof raw !== 'object') return null;
  if ((raw as Record<string, unknown>).t !== 'lf') return null;
  return buildFormTree(raw); // any throw here = real bug, surface it
}

/** Events that change one open form's data or properties. Opens and closes have their own routing. */
const FORM_CHANGES: ReadonlySet<BCEvent['type']> = new Set(['DataLoaded', 'RowDelta', 'PropertyChanged', 'BookmarkChanged', 'AddInCalled']);

export class PageContextRepository {
  private readonly store = new PageContextStore();
  private readonly router = new PageEventRouter();
  private readonly reducer = new FormStateReducer();
  private readonly sectionResolver = new SectionResolver();
  /**
   * How an event reached the page that holds its form: with a call on that page, or with another
   * one. Callers replay one response onto several pages (a drill-down's target and source), and a
   * change applied twice would insert its row twice or put an older value back.
   */
  private readonly delivered = new WeakMap<BCEvent, 'own' | 'other'>();

  get(pageContextId: string): PageContext | undefined {
    return this.store.get(pageContextId);
  }

  getByFormId(formId: string): PageContext | undefined {
    return this.store.getByFormId(formId);
  }

  create(
    pageContextId: string,
    rootFormId: string,
    options?: { isModal?: boolean; ownerPageContextId?: string },
  ): PageContext {
    const rootForm = this.reducer.createInitial(rootFormId);
    const headerSection = this.sectionResolver.createHeaderSection(rootFormId);

    const ctx: PageContext = {
      pageContextId,
      rootFormId,
      pageType: 'Unknown',
      caption: '',
      forms: new Map([[rootFormId, rootForm]]),
      sections: new Map([['header', headerSection]]),
      dialogs: [],
      ownedFormIds: [rootFormId],
      isModal: options?.isModal ?? false,
      ...(options?.ownerPageContextId ? { ownerPageContextId: options.ownerPageContextId } : {}),
      generation: 0,
    };

    this.store.set(pageContextId, ctx);
    this.store.indexFormId(rootFormId, pageContextId);
    return ctx;
  }

  /** Apply events that belong to no single page's call, each to the page that holds its form. */
  applyEvents(events: readonly BCEvent[]): void {
    // Track which pcIds were mutated so we can bump generation once per batch.
    const mutated = new Set<string>();
    for (const event of events) {
      if (this.holderOf(event) !== undefined && !this.claim(event, 'other')) continue;
      const pcId = this.applyEvent(event);
      if (pcId !== undefined) mutated.add(pcId);
    }
    for (const pcId of mutated) this.bumpGeneration(pcId);
  }

  /**
   * Apply a call's events to the page it addressed, and what changes a form of another open page to
   * that page. BC answers a call with the changes of every open form: AL that ends when a dialog or
   * card is answered refreshes the list behind it in that reply, and a FactBox refill comes with
   * whatever call is running when BC gets to it, once.
   */
  applyToPage(pageContextId: string, events: readonly BCEvent[]): PageContext | undefined {
    let anyMutated = false;
    const others = new Set<string>();
    for (const event of events) {
      const holder = this.holderOf(event);
      if (holder !== undefined && !this.claim(event, holder === pageContextId ? 'own' : 'other')) continue;
      const pcId = this.applyEvent(event, holder ?? pageContextId);
      if (pcId === undefined) continue;
      if (holder !== undefined && holder !== pageContextId) others.add(holder);
      else anyMutated = true;
    }
    if (anyMutated) this.bumpGeneration(pageContextId);
    for (const pcId of others) this.bumpGeneration(pcId);
    return this.store.get(pageContextId);
  }

  /**
   * Apply what a call's events change or close on pages other than the one it addressed, for a call
   * without a page of its own (a report, a search) or whose page is gone (a close). What BC opened
   * is the caller's to register.
   */
  applyToOtherPages(events: readonly BCEvent[], addressed?: string): void {
    this.applyEvents(events.filter(e => {
      if (!('formId' in e) || e.type === 'FormCreated' || e.type === 'DialogOpened') return false;
      const pcId = this.store.lookupPcId(e.formId);
      return pcId !== undefined && pcId !== addressed;
    }));
  }

  /** The open page that holds the form a change is on; undefined for any other event. */
  private holderOf(event: BCEvent): string | undefined {
    if (!FORM_CHANGES.has(event.type) || !('formId' in event)) return undefined;
    const pcId = this.store.lookupPcId(event.formId);
    return pcId !== undefined && this.store.get(pcId)?.forms.has(event.formId) ? pcId : undefined;
  }

  /**
   * Whether a change may still be applied to its page. Once only when another page's call brought
   * it; the page's own call may replay it (ChildFormHydrationStrategy, for parts registered since).
   */
  private claim(event: BCEvent, via: 'own' | 'other'): boolean {
    const before = this.delivered.get(event);
    if (before === 'other' || (via === 'other' && before !== undefined)) return false;
    this.delivered.set(event, via);
    return true;
  }

  /** Bump the generation counter on a page context by 1. */
  private bumpGeneration(pcId: string): void {
    const page = this.store.get(pcId);
    if (!page) return;
    this.store.set(pcId, { ...page, generation: page.generation + 1 });
  }

  /**
   * Apply a single event. Returns the pcId if the event mutated page state
   * (a new object was written to the store), or `undefined` for no-ops /
   * unmatched events. Callers use the return value to bump generation counters.
   */
  private applyEvent(event: BCEvent, targetPcId?: string): string | undefined {
    if (event.type === 'ControlInserted' || event.type === 'ControlRemoved') {
      const swapped = this.swapHostedPart(event);
      if (swapped !== null) return swapped;
    }
    const decision = this.router.route(event, this.store, targetPcId);

    switch (decision.kind) {
      case 'Unmatched':
        return undefined;

      case 'AddChildForm':
        this.addChildForm(decision.pcId, event as BCEvent & { type: 'FormCreated' });
        return decision.pcId;

      case 'UpdateRootForm':
        this.applyRootControlTree(
          decision.pcId,
          (event as BCEvent & { type: 'FormCreated' }).formId,
          (event as BCEvent & { type: 'FormCreated' }).controlTree,
        );
        return decision.pcId;

      case 'FormClosed': {
        const page = this.store.get(decision.pcId);
        this.dropClosedDialogFromOwners(decision.pcId, decision.formId);
        // A page whose root form closed is gone, a registered dialog included: kept with
        // invalid sections it stayed listed as open, and the next read answered "Section
        // 'header' not found" listing 'header' (payload review 2026-11-24). Parts go with it.
        if (page && page.rootFormId === decision.formId) {
          this.store.removePage(decision.pcId);
          return decision.pcId;
        }
        const changed = this.markFormClosed(decision.pcId, decision.formId);
        return changed ? decision.pcId : undefined;
      }

      case 'ModalRootLayout':
        this.applyRootControlTree(
          decision.pcId,
          decision.formId,
          (event as BCEvent & { type: 'DialogOpened' }).controlTree,
        );
        return decision.pcId;

      case 'AddDialog':
        this.addDialog(decision.pcId, event as BCEvent & { type: 'DialogOpened' });
        return decision.pcId;

      case 'ApplyToForm': {
        const page = this.store.get(decision.pcId);
        if (!page) return undefined;

        const form = page.forms.get(decision.formId);
        if (!form) return undefined;

        const updated = this.reducer.apply(form, event);

        // If the primary form didn't accept the event (no-op) and we have a
        // child repeater candidate, try routing to it.
        // BC sends lines data with the ROOT formId but the child repeater's controlPath.
        if (updated === form && decision.childRepeaterFormId) {
          const childForm = page.forms.get(decision.childRepeaterFormId);
          if (childForm) {
            const childUpdated = this.reducer.apply(childForm, event);
            if (childUpdated !== childForm) {
              const forms = new Map(page.forms);
              forms.set(childForm.formId, childUpdated);
              this.store.set(decision.pcId, { ...page, forms });
              return decision.pcId;
            }
          }
        }

        // Route PropertyChanged events to factbox forms when the controlPath
        // matches a factbox field. BC sends factbox data changes on the ROOT
        // formId. This fires regardless of whether the primary form accepted
        // the event (the factbox field path takes priority over root). Only
        // skipped if child-repeater already handled the event (early return above).
        // Verified from decompiled WebLogicalFormObserver.cs.
        if (decision.factboxFormId) {
          const factboxForm = page.forms.get(decision.factboxFormId);
          if (factboxForm) {
            const factboxUpdated = this.reducer.apply(factboxForm, event);
            if (factboxUpdated !== factboxForm) {
              const forms = new Map(page.forms);
              forms.set(factboxForm.formId, factboxUpdated);
              this.store.set(decision.pcId, { ...page, forms });
              return decision.pcId; // Don't also apply to root form
            }
          }
        }

        // Commit the primary result (may be unchanged if it was truly a no-op
        // and no child route matched). Only report mutation if the form actually changed.
        const forms = new Map(page.forms);
        forms.set(decision.formId, updated);
        this.store.set(decision.pcId, { ...page, forms });
        return updated !== form ? decision.pcId : undefined;
      }
    }
  }

  private addChildForm(pcId: string, event: BCEvent & { type: 'FormCreated' }): void {
    const page = this.store.get(pcId);
    if (!page) return;

    // Idempotent: a repeated FormCreated for a child already in this page
    // (factbox reload with LoadForm openForm:true, isReload FormToShow) must
    // update the tree in place — NOT reset its FormState (dropping loaded rows),
    // duplicate its section, or re-append it to ownedFormIds.
    const existingChild = page.forms.get(event.formId);
    if (existingChild) {
      const tree = tryBuildFormTree(event.controlTree);
      if (tree) {
        const forms = new Map(page.forms);
        forms.set(event.formId, { ...existingChild, root: tree });
        this.store.set(pcId, { ...page, forms });
      }
      return;
    }

    // Create FormState for child
    const childForm = this.reducer.createInitial(event.formId, event.parentFormId);
    const tree = tryBuildFormTree(event.controlTree) ?? childForm.root;
    const withData: FormState = {
      ...childForm,
      root: tree,
    };

    // Derive section. deriveSection re-parses the raw controlTree via
    // buildFormTree (unguarded), which throws on exactly the malformed inputs
    // tryBuildFormTree tolerates above. Fall back to a plain subpage so a bad
    // child tree can't abort the whole event batch mid-apply.
    let section: SectionDescriptor;
    try {
      section = this.sectionResolver.deriveSection(page, event.formId, event.controlTree);
    } catch {
      section = { sectionId: `subpage:${event.formId}`, kind: 'subpage', caption: 'Subpage', formId: event.formId, valid: true };
    }

    // Update PageContext
    const forms = new Map(page.forms);
    forms.set(event.formId, withData);

    const sections = new Map(page.sections);
    sections.set(section.sectionId, section);

    // Infer Document page type if we have a lines section and the root did not name its type
    let pageType = page.pageType;
    if (pageType === 'Unknown' && [...sections.values()].some(s => s.kind === 'lines')) pageType = 'Document';

    this.store.set(pcId, {
      ...page,
      forms,
      sections,
      pageType,
      ownedFormIds: [...page.ownedFormIds, event.formId],
    });

    // Index the new formId AFTER creation
    this.store.indexFormId(event.formId, pcId);
  }

  /**
   * Apply a control tree as the page's root form layout. Shared between
   * `FormCreated` (regular pages) and `DialogOpened` (modal-rooted pages such
   * as wizards / request pages).
   */
  private applyRootControlTree(pcId: string, formId: string, controlTree: unknown): void {
    const page = this.store.get(pcId);
    if (!page) return;

    const existingForm = page.forms.get(formId);
    const base = existingForm ?? this.reducer.createInitial(formId);
    const tree = tryBuildFormTree(controlTree) ?? base.root;
    const updated: FormState = { ...base, root: tree };

    // Update pageType + caption from the new tree's root.
    const updatedPageType = isLogicalFormNode(tree) && tree.pageType !== 'Unknown' ? tree.pageType : page.pageType;
    const updatedCaption = isLogicalFormNode(tree) ? (tree.properties.caption || page.caption) : page.caption;

    const forms = new Map(page.forms);
    forms.set(formId, updated);

    this.store.set(pcId, {
      ...page,
      forms,
      pageType: updatedPageType,
      caption: updatedCaption,
    });
    this.registerFilterSubForms(pcId, tree);
  }

  /**
   * A request page's data item filters are hosted forms of their own (report-filters.ts). They are
   * kept as forms of the page, so BC's changes to their filter lines (named by refFormId) reach
   * their trees, but they get no section: they hold no fields or rows, and nothing is loaded for
   * them (the request page arrives with its lines).
   */
  private registerFilterSubForms(pcId: string, root: FormNode): void {
    for (const node of walkTree(root)) {
      if (!isFormHostNode(node) || !node.hostedFormServerId || !isFilterSubForm(node.hostedFormControlTree)) continue;
      const page = this.store.get(pcId);
      const tree = tryBuildFormTree(node.hostedFormControlTree);
      if (!page || !tree || page.forms.has(node.hostedFormServerId)) continue;
      const forms = new Map(page.forms);
      forms.set(node.hostedFormServerId, { ...this.reducer.createInitial(node.hostedFormServerId, page.rootFormId), root: tree });
      this.store.set(pcId, { ...page, forms, ownedFormIds: [...page.ownedFormIds, node.hostedFormServerId] });
      this.store.indexFormId(node.hostedFormServerId, pcId);
    }
  }

  /** Mark a section as invalid (no longer surfaced via buildSection / buildAllSections). */
  invalidateSection(pageContextId: string, sectionId: string): void {
    const page = this.store.get(pageContextId);
    if (!page) return;
    const old = page.sections.get(sectionId);
    if (!old || !old.valid) return;
    const sections = new Map(page.sections);
    sections.set(sectionId, { ...old, valid: false });
    this.store.set(pageContextId, { ...page, sections });
  }

  private markFormClosed(pcId: string, formId: string): boolean {
    const page = this.store.get(pcId);
    if (!page) return false;

    // A child FormClosed must never tear down the page's own root form.
    const isRoot = formId === page.rootFormId;

    // Mark any sections that reference this formId as invalid. A root close takes its
    // parts with it: BC sends State 0 for the root only (live cronus28: closing fixture
    // wizard 50990 left its list part's section valid, serving stale rows).
    let changed = false;
    const sections = new Map(page.sections);
    for (const [sectionId, section] of sections) {
      if ((isRoot || section.formId === formId) && section.valid) {
        sections.set(sectionId, { ...section, valid: false });
        changed = true;
      }
    }

    // For non-root forms, also drop the form itself so long-lived contexts
    // (Role Center) don't accumulate every dialog/child ever opened: remove it
    // from forms/dialogs/ownedFormIds and deindex the formId (which otherwise
    // reports closed dialogs as open and leaks the formId index forever).
    let forms = page.forms;
    let dialogs = page.dialogs;
    let ownedFormIds = page.ownedFormIds;
    if (!isRoot) {
      if (page.forms.has(formId)) {
        const nextForms = new Map(page.forms);
        nextForms.delete(formId);
        forms = nextForms;
        changed = true;
      }
      if (page.dialogs.some(d => d.formId === formId)) {
        dialogs = page.dialogs.filter(d => d.formId !== formId);
        changed = true;
      }
      if (page.ownedFormIds.includes(formId)) {
        ownedFormIds = page.ownedFormIds.filter(id => id !== formId);
        changed = true;
      }
      this.store.deindexFormId(formId);
    }

    if (!changed) return false;

    this.store.set(pcId, { ...page, sections, forms, dialogs, ownedFormIds });
    return true;
  }

  /**
   * A dialog registered as its own page context re-indexes its formId, so its
   * FormClosed routes there and never reaches the page that opened it. Drop the
   * closed dialog from that opener's `dialogs` (and owned forms) as well, or
   * lookups such as the upload dialog search would keep finding a closed form.
   */
  private dropClosedDialogFromOwners(closedPcId: string, formId: string): void {
    for (const pcId of this.store.listPageContextIds()) {
      if (pcId === closedPcId) continue;
      const page = this.store.get(pcId);
      if (!page || !page.dialogs.some(d => d.formId === formId)) continue;
      this.store.set(pcId, {
        ...page,
        dialogs: page.dialogs.filter(d => d.formId !== formId),
        ownedFormIds: page.ownedFormIds.filter(id => id !== formId),
      });
    }
  }

  private addDialog(pcId: string, event: BCEvent & { type: 'DialogOpened' }): void {
    const page = this.store.get(pcId);
    if (!page) return;

    this.store.set(pcId, {
      ...page,
      dialogs: [...page.dialogs, { formId: event.formId, ownerFormId: event.ownerFormId, controlTree: event.controlTree }],
      ownedFormIds: [...page.ownedFormIds, event.formId],
    });

    this.store.indexFormId(event.formId, pcId);
  }

  /**
   * A part whose form changes after its fhc was built (#68): BC sends ChildRemoved for
   * the old hosted form and ChildInserted with the new `lf` on the fhc (decompiled
   * `FormHostControlObserver.GetChangesCore`). Drops the old part, points the host's
   * fhc node at the new form and registers it. Returns null when the event is not on
   * a known fhc (a filter line insert, say), so normal routing handles it.
   */
  private swapHostedPart(event: BCEvent & { type: 'ControlInserted' | 'ControlRemoved' }): string | undefined | null {
    const hostFormId = event.refFormId ?? event.formId;
    const pcId = this.store.lookupPcId(hostFormId);
    const host = pcId ? this.store.get(pcId)?.forms.get(hostFormId) : undefined;
    const node = host ? buildPathIndex(host.root).get(event.controlPath) : undefined;
    if (!pcId || !host || !node || !isFormHostNode(node)) return null;

    const lf = event.type === 'ControlInserted' ? event.control : undefined;
    const serverId = typeof lf?.ServerId === 'string' ? lf.ServerId : '';
    if (serverId && serverId === node.hostedFormServerId) return undefined;
    if (node.hostedFormServerId) {
      // Drop the old part's sections outright so the new form takes over their ids
      // (`lines`, not `lines#2`): callers keep addressing the part the same way.
      const oldId = node.hostedFormServerId;
      this.markFormClosed(pcId, oldId);
      const p = this.store.get(pcId)!;
      this.store.set(pcId, { ...p, sections: new Map([...p.sections].filter(([, s]) => s.formId !== oldId)) });
    }

    const caption = [lf?.Caption, node.properties.caption, node.properties.designName]
      .map(v => (typeof v === 'string' ? v.trim() : '')).find(Boolean) ?? '';
    const swapped: FormHostNode = {
      ...node,
      hostedFormServerId: serverId,
      hostedFormCaption: caption,
      hostedFormIsSubForm: lf?.IsSubForm === true,
      hostedFormIsPart: lf?.IsPart === true,
      hostedFormControlTree: lf,
    };
    const page = this.store.get(pcId)!;
    const forms = new Map(page.forms);
    forms.set(hostFormId, { ...host, root: replaceNode(host.root, event.controlPath, swapped) });
    this.store.set(pcId, { ...page, forms });

    if (serverId) {
      this.registerDiscoveredChildForm(pcId, {
        serverId, caption, controlTree: lf, isSubForm: swapped.hostedFormIsSubForm, isPart: swapped.hostedFormIsPart,
      });
    }
    return pcId;
  }

  /** Register a child form discovered from fhc/lf nodes in the control tree. */
  registerDiscoveredChildForm(pcId: string, child: DiscoveredChildForm): void {
    const page = this.store.get(pcId);
    if (!page) return;

    // Don't re-register if already known
    if (page.forms.has(child.serverId)) return;

    // Build the child form's state from the tree
    const tree = tryBuildFormTree(child.controlTree);
    const childForm: FormState = {
      ...this.reducer.createInitial(child.serverId, page.rootFormId),
      ...(tree ? { root: tree } : {}),
    };

    // Derive section: use IsSubForm to distinguish lines from factboxes
    const section = child.isSubForm
      ? this.sectionResolver.deriveSection(page, child.serverId, child.controlTree, child.caption)
      : this.deriveFactboxSection(page, child, tree);

    const forms = new Map(page.forms);
    forms.set(child.serverId, childForm);

    const sections = new Map(page.sections);
    sections.set(section.sectionId, section);

    // Infer Document only when the root did not name its type: a wizard (NavigatePage)
    // with a lines part must stay a NavigatePage, classifyWizardNav keys off it.
    let pageType = page.pageType;
    if (section.kind === 'lines' && pageType === 'Unknown') pageType = 'Document';

    this.store.set(pcId, {
      ...page,
      forms,
      sections,
      pageType,
      ownedFormIds: [...page.ownedFormIds, child.serverId],
    });

    this.store.indexFormId(child.serverId, pcId);
  }

  private deriveFactboxSection(page: PageContext, child: DiscoveredChildForm, tree: FormNode | null) {
    const caption = child.caption || 'FactBox';
    const base = `factbox:${caption}`;
    let sectionId = base;
    if (page.sections.has(sectionId)) {
      for (let i = 2; ; i++) {
        sectionId = `${base}#${i}`;
        if (!page.sections.has(sectionId)) break;
      }
    }
    return {
      sectionId,
      kind: 'factbox' as const,
      caption,
      formId: child.serverId,
      valid: true,
      // A ListPart FactBox (an extension's part, the Notes system part) reads as rows.
      repeaterControlPath: tree ? treeRepeaters(tree).keys().next().value : undefined,
    };
  }

  /**
   * Update cells of a loaded row with values BC reported for it outside a row update (the echo of a
   * line write). A cell keeps its other properties; its display and typed value are replaced
   * together, so a value BC did not repeat does not stay behind.
   */
  setRowValues(pageContextId: string, formId: string, repeaterPath: string, bookmark: string, values: Readonly<Record<string, object>>): void {
    const page = this.store.get(pageContextId);
    const form = page?.forms.get(formId);
    const rows = form?.rows.get(repeaterPath);
    if (!page || !form || !rows || Object.keys(values).length === 0) return;
    const updated = rows.map(r => {
      if (r.bookmark !== bookmark) return r;
      const cells: Record<string, unknown> = { ...r.cells };
      for (const [key, value] of Object.entries(values)) {
        const { stringValue: _s, objectValue: _o, ...rest } = (typeof cells[key] === 'object' && cells[key] !== null ? cells[key] : {}) as Record<string, unknown>;
        cells[key] = { ...rest, ...value };
      }
      return { ...r, cells };
    });
    const forms = new Map(page.forms);
    forms.set(formId, { ...form, rows: new Map(form.rows).set(repeaterPath, updated) });
    this.store.set(pageContextId, { ...page, forms });
  }

  /**
   * Directly seed repeater rows into a form's FormState.rows map.
   *
   * Used by LookupService to populate inline rows that BC delivers inside the
   * LookupFormReady control tree (rc.Data.Rows.LoadedRows) rather than via
   * separate DataLoaded events. The rows must already be in RepeaterRow format
   * (bookmark + cells with columnBinderName keys).
   *
   * No-op if the page context or form is not found, or if the repeater path
   * has no corresponding node in the form tree.
   */
  seedRepeaterRows(
    pageContextId: string,
    formId: string,
    repeaterPath: string,
    rows: ReadonlyArray<import('./types.js').RepeaterRow>,
  ): void {
    const page = this.store.get(pageContextId);
    if (!page) return;
    const form = page.forms.get(formId);
    if (!form) return;

    const newRowsMap = new Map(form.rows);
    newRowsMap.set(repeaterPath, rows);
    const updatedForm = { ...form, rows: newRowsMap };
    const forms = new Map(page.forms);
    forms.set(formId, updatedForm);
    this.store.set(pageContextId, { ...page, forms, generation: page.generation + 1 });
  }

  remove(pageContextId: string): void {
    this.store.removePage(pageContextId);
  }

  /** The form ids of the lookups kept for a page's fields (see lookup-context.ts). */
  lookupFormsOf(pageContextId: string): Array<{ formId: string; hidden: boolean }> {
    return this.store.lookupsOf(pageContextId).map(id => this.store.get(id)!).map(p => ({ formId: p.rootFormId, hidden: p.hidden === true }));
  }

  /** Record whether BC keeps a lookup hidden for reuse. */
  setHidden(pageContextId: string, hidden: boolean): void {
    const page = this.store.get(pageContextId);
    if (page) this.store.set(pageContextId, { ...page, hidden });
  }

  /** Remove all page contexts (e.g., after session recovery). */
  clearAll(): void {
    this.store.clear();
  }

  listPageContextIds(): string[] { return this.store.listPageContextIds(); }

  listPageContextSummaries(): Array<{ id: string; caption: string }> {
    return this.store.listPageContextSummaries();
  }

  get size(): number { return this.store.size; }
}
