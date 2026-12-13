// src/protocol/section-resolver.ts
import { buildFormTree } from './form-tree-builder.js';
import { repeaters as treeRepeaters, type KeyBy } from './form-views.js';
import { ok, err, type Result } from '../core/result.js';
import { SectionNotFoundError } from '../core/errors.js';
import type { PageContext } from './page-context.js';
import type { FormState } from './form-state.js';
import type { RepeaterRow } from './types.js';
import type { RepeaterNode } from './form-node.js';

export type SectionKind = 'header' | 'lines' | 'factbox' | 'requestPage' | 'subpage';

export interface SectionDescriptor {
  readonly sectionId: string;
  readonly kind: SectionKind;
  readonly caption: string;
  readonly formId: string;
  readonly repeaterControlPath?: string;
  readonly valid: boolean;
}

export interface ResolvedSection {
  section: SectionDescriptor;
  form: FormState;
  repeater: RepeaterNode | null;
  rows: readonly RepeaterRow[];
}

export class SectionResolver {
  createHeaderSection(rootFormId: string): SectionDescriptor {
    return { sectionId: 'header', kind: 'header', caption: 'Header', formId: rootFormId, valid: true };
  }

  deriveSection(
    parentPageContext: PageContext,
    childFormId: string,
    childControlTree: unknown,
    /** The hosting fhc's caption fallback (see buildFormHost), used when the part's own caption is blank. */
    hostCaption?: string,
  ): SectionDescriptor {
    // Build the child form's tree to inspect repeater structure. Note: BC sends
    // child form trees as raw lf JSON in FormCreated/DialogOpened payloads,
    // which is exactly what buildFormTree expects.
    const childRoot = buildFormTree(childControlTree);
    const reps = treeRepeaters(childRoot);

    // Wire discriminators on the child lf root (verified from decompiled
    // LogicalFormSerializer, BC28): IsSubForm marks a lines subpage; IsPart
    // marks a hosted part. A lines subpage compiles to a Part too, so it sets
    // BOTH IsSubForm AND IsPart — meaning `!isPart` alone cannot exclude
    // factboxes. The reliable split:
    //   - lines   = has a repeater AND (it is a subform OR it is not a part)
    //   - factbox = a part that is NOT a subform (ListPart/CardPart FactBox)
    //   - subpage = everything else (incl. a card-style subform with no repeater)
    const raw = (childControlTree && typeof childControlTree === 'object')
      ? childControlTree as Record<string, unknown>
      : {};
    const isSubForm = raw['IsSubForm'] === true;
    const isPart = raw['IsPart'] === true;
    const ownCaption = childRoot.properties.caption?.trim() || hostCaption || '';

    if (reps.size > 0 && (isSubForm || !isPart)) {
      const [repeaterPath] = reps.keys();
      const id = this.uniqueSectionId(parentPageContext, 'lines');
      return {
        sectionId: id, kind: 'lines',
        caption: ownCaption || 'Lines',
        formId: childFormId,
        repeaterControlPath: repeaterPath,
        valid: true,
      };
    }

    if (isPart && !isSubForm) {
      const caption = ownCaption || 'FactBox';
      const id = this.uniqueSectionId(parentPageContext, `factbox:${caption}`);
      // A ListPart FactBox (an extension's part, the Notes system part) reads as rows.
      const [repeaterPath] = reps.keys();
      return {
        sectionId: id, kind: 'factbox', caption, formId: childFormId, valid: true,
        ...(repeaterPath ? { repeaterControlPath: repeaterPath } : {}),
      };
    }

    const caption = ownCaption || 'Subpage';
    const id = this.uniqueSectionId(parentPageContext, `subpage:${caption}`);
    return { sectionId: id, kind: 'subpage', caption, formId: childFormId, valid: true };
  }

  private uniqueSectionId(ctx: PageContext, base: string): string {
    if (!ctx.sections.has(base)) return base;
    for (let i = 2; ; i++) {
      const candidate = `${base}#${i}`;
      if (!ctx.sections.has(candidate)) return candidate;
    }
  }
}

/**
 * The section ids as `keyBy: 'designName'` names them, by internal id. A FactBox or subpage id is
 * built from the part's caption, which follows the user's language (live cronus28:
 * `factbox:Details` / `factbox:Detaljer`); here it is built from the hosted form's `DesignName`,
 * the AL name of the part's page (`factbox:Customer Statistics FactBox`). `header` and `lines`
 * do not change, and a part without a design name keeps its caption (#94).
 */
function designSectionIds(ctx: PageContext): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  const add = (id: string, base: string): void => {
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}#${i}`;
    taken.add(name);
    out.set(id, name);
  };
  const unnamed: string[] = [];
  for (const [id, s] of ctx.sections) {
    const part = s.kind === 'factbox' || s.kind === 'subpage';
    const designName = part ? ctx.forms.get(s.formId)?.root.properties.designName : undefined;
    if (designName) add(id, `${s.kind}:${designName}`);
    else unnamed.push(id);
  }
  // After the named ones, so a caption never takes a design name's id.
  for (const id of unnamed) add(id, id);
  return out;
}

/** The id to report a section under. */
export function sectionIdFor(ctx: PageContext, sectionId: string, keyBy?: KeyBy): string {
  return keyBy === 'designName' ? designSectionIds(ctx).get(sectionId) ?? sectionId : sectionId;
}

/**
 * A caller's section id -> the internal one. With `keyBy: 'designName'` only design-named ids
 * exist, like fields: anything else is refused, naming the ids to use. Otherwise the internal
 * (caption) id wins and a design-named id is accepted too, for tools without `keyBy`
 * (bc_addin_event). An unknown id is passed on for the caller's own error.
 */
export function resolveSectionId(ctx: PageContext | undefined, sectionId: string | undefined, keyBy?: KeyBy): Result<string | undefined, SectionNotFoundError> {
  if (!ctx || sectionId === undefined || (keyBy !== 'designName' && ctx.sections.has(sectionId))) return ok(sectionId);
  const ids = designSectionIds(ctx);
  const hit = [...ids].find(([, name]) => name === sectionId)?.[0];
  if (hit !== undefined && (keyBy !== 'designName' || ctx.sections.get(hit)!.valid)) return ok(hit);
  if (keyBy !== 'designName') return ok(sectionId);
  const available = [...ids].filter(([id]) => ctx.sections.get(id)!.valid).map(([, name]) => name);
  const what = hit === undefined ? `Section '${sectionId}' not found (keyBy "designName")` : `Section '${sectionId}' is no longer available`;
  return err(new SectionNotFoundError(`${what}. Available sections: ${JSON.stringify(available)}.`, available));
}

export function resolveSection(
  ctx: PageContext,
  sectionId?: string,
  defaultSection?: string,
): ResolvedSection | { error: string; availableSections: string[] } {
  const id = sectionId ?? defaultSection ?? 'header';
  const section = ctx.sections.get(id);
  if (!section) {
    const available = Array.from(ctx.sections.keys());
    return { error: `Section '${id}' not found. Available sections: ${JSON.stringify(available)}.`, availableSections: available };
  }
  if (!section.valid) {
    return {
      error: `Section '${id}' is no longer available. The page may have been modified. Try re-opening the page.`,
      availableSections: Array.from(ctx.sections.keys()).filter(s => ctx.sections.get(s)?.valid !== false),
    };
  }
  const form = ctx.forms.get(section.formId);
  if (!form) {
    return { error: `Form for section '${id}' not found (formId: ${section.formId}).`, availableSections: Array.from(ctx.sections.keys()) };
  }
  const reps = treeRepeaters(form.root);
  const repeater = section.repeaterControlPath
    ? (reps.get(section.repeaterControlPath) ?? null)
    : (reps.size > 0 ? reps.values().next().value! : null);
  const rows = repeater ? (form.rows.get(repeater.controlPath) ?? []) : [];
  return { section, form, repeater, rows };
}
