import type { BCEvent, DialogOpenedEvent, FormCreatedEvent, ValidationResultItem } from './types.js';
import { describeDialog, extractValidationErrors } from './mutation-result.js';
import { extractRows } from './form-state.js';
import { BusinessValidationError, BusinessError } from '../core/errors.js';
import type { PageContextRepository } from './page-context-repo.js';
import { fields as treeFields, fieldName, type KeyBy } from './form-views.js';

/** BC ValidationResults items as MCP field messages: caption-named (keyBy: design-named) field, controlPath, message, hint. */
export function fieldMessages(items: ReadonlyArray<ValidationResultItem>, repo?: PageContextRepository, keyBy?: KeyBy): Array<{
  field?: string; controlPath?: string; message: string; hint?: string; severity: string;
}> {
  return items.map(item => {
    const origin = item.OriginatingControl;
    const field = origin && repo ? controlCaption(repo, origin.formId, origin.controlPath, keyBy) : undefined;
    return {
      ...(field ? { field } : {}),
      ...(origin?.controlPath ? { controlPath: origin.controlPath } : {}),
      message: item.Description,
      ...(item.DescriptionShort ? { hint: item.DescriptionShort } : {}),
      severity: item.Severity,
    };
  });
}

/** The caption of the field at `controlPath` on form `formId`, when a page context holds that form. */
function controlCaption(repo: PageContextRepository, formId: string, controlPath: string, keyBy?: KeyBy): string | undefined {
  const root = repo.getByFormId(formId)?.forms.get(formId)?.root;
  const field = root && treeFields(root).find(f => f.controlPath === controlPath);
  return (field && fieldName(field, keyBy)) || undefined;
}

/**
 * Inspect a batch of BC events and return a typed business error if the
 * operation was rejected, or null when the events represent normal success.
 *
 * Precedence (highest to lowest):
 *   1. ValidationResults with Severity='Error' -> BusinessValidationError
 *   2. MessageToShow with messageType 'Error' or 'Fatal' -> BusinessError (source:'message')
 *   3. DialogOpened with MappingHint='ErrorDialog' -> BusinessError (source:'dialog')
 *   4. Page 700 "Error Messages" opened with an Error row -> BusinessError (source:'errorMessages')
 *   5. The reply's own completion says Failed and nothing opened -> BusinessError (source:'result'),
 *      with the message a PromptDialog shows for it when the action ran on one (`actionFormId`)
 *
 * Pure function — no side effects, no live BC interaction.
 */
export function classifyBusinessError(
  events: BCEvent[],
  repo?: PageContextRepository,
  keyBy?: KeyBy,
  actionFormId?: string,
): BusinessValidationError | BusinessError | null {
  // 1. Field-level validation errors (highest precedence)
  const allValidation = extractValidationErrors(events);
  const errorItems = allValidation.filter(item => item.Severity === 'Error');
  if (errorItems.length > 0) {
    const fieldErrors = errorItems.map(item => {
      const origin = item.OriginatingControl;
      return {
        field: origin && repo ? controlCaption(repo, origin.formId, origin.controlPath, keyBy) : undefined,
        controlPath: origin?.controlPath,
        description: item.Description,
        descriptionShort: item.DescriptionShort,
      };
    });
    return new BusinessValidationError(fieldErrors);
  }

  // 2. MessageToShow with error/fatal severity
  for (const event of events) {
    if (event.type === 'MessageToShow') {
      const { messageType, text } = event;
      if (messageType === 'Error' || messageType === 'Fatal') {
        return new BusinessError({ bcText: text, severity: messageType, source: 'message' });
      }
    }
  }

  // 3. Error dialog (MappingHint='ErrorDialog')
  for (const event of events) {
    if (event.type === 'DialogOpened') {
      const ct = event.controlTree;
      if (ct === null || ct === undefined || typeof ct !== 'object') continue;
      const tree = ct as Record<string, unknown>;
      // Accept both PascalCase and lowercase keys (decoder normalises but be defensive)
      const hint = (tree['MappingHint'] ?? tree['mappingHint']) as string | undefined;
      if (hint !== 'ErrorDialog') continue;
      const message = (tree['Message'] ?? tree['message']) as string | undefined;
      const caption = (tree['Caption'] ?? tree['caption']) as string | undefined;
      const bcText =
        (typeof message === 'string' && message) ||
        (typeof caption === 'string' && caption) ||
        '(BC raised an error dialog with no message text)';
      return new BusinessError({ bcText, severity: 'Error', source: 'dialog' });
    }
  }

  // 4. Page 700 "Error Messages" (#53). Error Message Management collects posting errors
  //    and shows them as this non-modal page instead of an error dialog: Sales-Post's
  //    "There is nothing to post" after the post confirm arrives as FormToShow (CacheKey
  //    `700:embedded(False)`) plus a DataLoaded of its rows, in the same response
  //    (live cronus291, BC 29.1). Only rows whose Message Type (table 700 field 4, cell
  //    `*_c4`) is Error (ordinal 0) count: a warnings-only page does not mean failure.
  const errorText = errorMessagesPageText(events);
  if (errorText !== null) {
    return new BusinessError({ bcText: errorText, severity: 'Error', source: 'errorMessages' });
  }

  // 5. CompletedInteractionReason.Failed: LogicalAction.DoInvoke returned ValidationError (the form
  //    has errors, the action never ran) or its ErrorHandler caught an exception. With a dialog or
  //    page open the caller needs that instead.
  const failed = events.some(e => e.type === 'InvokeCompleted' && !e.pushed
    && e.completedInteractions.some(c => (c.result as { reason?: unknown } | null | undefined)?.reason === REASON_FAILED));
  if (failed && !events.some(e => e.type === 'DialogOpened' || e.type === 'FormCreated')) {
    const shown = repo && actionFormId ? promptDialogMessage(repo, actionFormId) : undefined;
    return new BusinessError({
      bcText: shown ?? 'BC reported that the action failed, without a message. A field on the page may hold an invalid value.',
      severity: 'Error', source: 'result',
    });
  }

  return null;
}

/**
 * The error a PromptDialog (Copilot dialog) shows in its message area for the action that just
 * failed, or undefined. Live, BC Online 29.2: two failed Generate actions answered Result reason 2
 * with no error dialog, the error being the Caption of a static string control on the dialog form
 * (`server:c[5]`, StyleView 5 on the first failure; the second sent no StyleView, unchanged).
 *
 * PromptDialogMessageHelper (decompiled BC 29.0/29.1) finds that area as the form's direct child
 * StaticStringControl named "Message"; SetMessageText puts an error there styled Attention (5),
 * DisplayCustomMessages a message the AL logged during the action styled Standard (1), and
 * ClearMessages (FormActionContext.BeforeActionInvoked, before every action) sets it to null,
 * which the Caption getter sends as "" (ControlAmbientPropertyHelper defaults to string.Empty).
 * On the wire it carries `MappingHint: "PromptMessage"` (PromptDialogBuilder.BuildMessage in
 * Microsoft.Dynamics.Nav.Client.Builder.dll, decompiled from the 29.0 platform; not in
 * reference/). DisplayCustomMessages runs after a failed action too (actionControl.Invoke
 * returns the failure instead of throwing), so a Standard-styled text is a logged message, not
 * the error, and is not used.
 */
function promptDialogMessage(repo: PageContextRepository, formId: string): string | undefined {
  const root = repo.getByFormId(formId)?.forms.get(formId)?.root;
  const children = root && 'children' in root ? root.children : [];
  const area = children.find(c => c.properties.mappingHint === 'PromptMessage');
  if (!area || area.properties.styleView === STYLE_VIEW_STANDARD) return undefined;
  return area.properties.caption?.trim() || undefined;
}

/** Decompiled ClientMessageType: the DialogType of a MessageForm that reports an error (Error, Fatal). Permission 6 is QueryForUniqueKeyHandler's OK/Cancel form, no error. */
const ERROR_DIALOG_TYPES = new Set<unknown>([3, 4]);

/**
 * The error a dialog reports, or null when it is no error dialog. For an OpenForm answered by a
 * dialog instead of a page (#105). Not only `MappingHint: ErrorDialog`: MessageForm sets that
 * hint on one of its error dialogs, while an actionable error (ErrorInfo with actions) and a
 * text-only one (e.g. an unopenable bookmark) carry just their DialogType (decompiled BC 28.0
 * MessageForm.BuildActionableErrorLogicalDialog / BuildLogicalDialog, LogicalMessageDialogSerializer).
 */
export function errorDialogOf(event: DialogOpenedEvent): BusinessError | null {
  const tree = (event.controlTree ?? {}) as Record<string, unknown>;
  if (tree['MappingHint'] !== 'ErrorDialog' && !ERROR_DIALOG_TYPES.has(tree['DialogType'])) return null;
  const { message, title } = describeDialog(event.formId, tree);
  return new BusinessError({ bcText: message ?? title ?? '(BC raised an error dialog with no message text)', severity: 'Error', source: 'dialog' });
}

/** Decompiled `StyleView.Standard`: how PromptDialogMessageHelper styles a logged message. */
const STYLE_VIEW_STANDARD = 1;

/** Decompiled CompletedInteractionReason: Default 0, Aborted 1, Failed 2. */
const REASON_FAILED = 2;

const ERROR_MESSAGES_PAGE_ID = 700;

function errorMessagesPageText(events: BCEvent[]): string | null {
  const formIds = new Set(events
    .filter((e): e is FormCreatedEvent => e.type === 'FormCreated'
      && ((e.controlTree as { Metadata?: { id?: unknown } } | undefined)?.Metadata?.id === ERROR_MESSAGES_PAGE_ID))
    .map(e => e.formId));
  if (formIds.size === 0) return null;

  const texts: string[] = [];
  for (const event of events) {
    if (event.type !== 'DataLoaded' || !formIds.has(event.formId)) continue;
    for (const row of extractRows(event.rows)) {
      const cells = row.cells as Record<string, Cell>;
      const isError = Object.entries(cells).some(([key, c]) => key.endsWith('_c4') && c.objectValue === 0);
      if (!isError) continue;
      // The message is the row's longest text cell (selection cells hold the option captions).
      const text = Object.values(cells)
        .filter(c => c.type !== 'selection' && typeof c.stringValue === 'string')
        .map(c => (c.stringValue as string).trim())
        .sort((a, b) => b.length - a.length)[0];
      if (text) texts.push(text);
    }
  }
  return texts.length > 0 ? texts.join('\n') : null;
}

type Cell = { type?: unknown; objectValue?: unknown; stringValue?: unknown };
