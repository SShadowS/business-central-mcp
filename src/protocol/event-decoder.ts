import { notificationButtons } from './form-tree-builder.js';
import { HANDLER_TYPES } from './handler-types.js';
import { resolveChangeType, SESSION_EVENTS } from './wire-types.js';
import type {
  BCEvent, FormCreatedEvent, DialogOpenedEvent, MessageToShowEvent,
  DataLoadedEvent, RowDeltaEvent, PropertyChangedEvent, BookmarkChangedEvent, ControlInsertedEvent, ControlRemovedEvent, InvokeCompletedEvent,
  SessionInfoEvent, FileDownloadReadyEvent, AddInCalledEvent,
} from './types.js';

const MESSAGE_TYPES: readonly MessageToShowEvent['messageType'][] =
  ['None', 'Warning', 'Info', 'Error', 'Fatal', 'Confirm', 'Permission'];

/**
 * Give two dialogs the MappingHint of their kind, so every reader (error classifier, dialog DTO,
 * modal reconcile) treats them alike:
 * - A message dialog (`lmd`) with DialogType Error (3) or Fatal (4) is an error dialog. BC sets
 *   MappingHint ErrorDialog only in MessageForm.BuildErrorLogicalDialog, not for an actionable
 *   ErrorInfo (BuildActionableErrorLogicalDialog) or a plain message form (BuildLogicalDialog,
 *   used by MessageHelper's errors). All come from CreateMessageDialogCore. Live cronus28: an
 *   ErrorInfo with a button read as ok, and the next call reset the session.
 * - A processing-only report's request page has the hint ReportProcessingOnly. It is the same
 *   NavRequestPage: closing it is Cancel (live cronus28).
 */
function withDialogHint(tree: Record<string, unknown>): Record<string, unknown> {
  if (tree.MappingHint === 'ReportProcessingOnly') return { ...tree, MappingHint: 'RequestPage' };
  if (tree.t === 'lmd' && !tree.MappingHint && (tree.DialogType === 3 || tree.DialogType === 4)) {
    return { ...tree, MappingHint: 'ErrorDialog' };
  }
  return tree;
}

/**
 * Normalize BC's MessageToShow `Type` to the canonical messageType union,
 * tolerating casing variants (e.g. "error" → "Error"). An unrecognized or
 * numeric-ordinal value falls back to 'None' instead of leaking a non-union
 * value that `classifyBusinessError`'s exact `=== 'Error'` check would skip.
 */
function normalizeMessageType(raw: unknown): MessageToShowEvent['messageType'] {
  if (typeof raw === 'string') {
    const match = MESSAGE_TYPES.find(t => t.toLowerCase() === raw.toLowerCase());
    if (match) return match;
  }
  return 'None';
}

/**
 * A DataLoaded for each of a form's own repeaters whose rows BC put inline in the control
 * tree (`rc.Data.Rows.LoadedRows`). BC writes them when the repeater's BindingManager is
 * already filled at serialization (decompiled `LogicalControlSerializer.WriteDataProperty`),
 * which is the case for a list page AL shows with RunModal: no DataLoaded follows, and a
 * LoadForm is a no-op (`LoadFormInteraction.CanLoadData`: already DataLoaded). Live cronus291:
 * page 31 opened by "Select items..." arrives as DialogToShow with 49 inline rows (#59).
 * Paths are raw Children indices, as in `buildFormTree`; a hosted part (nested lf) is its
 * own form and is skipped.
 */
function inlineRows(formId: string, tree: Record<string, unknown>): DataLoadedEvent[] {
  const out: DataLoadedEvent[] = [];
  const visit = (node: Record<string, unknown>, path: string): void => {
    if (!Array.isArray(node.Children)) return;
    node.Children.forEach((child: unknown, i: number) => {
      if (!child || typeof child !== 'object') return;
      const c = child as Record<string, unknown>;
      const childPath = `${path}${path === 'server:' ? '' : '/'}c[${i}]`;
      if (c.t === 'lf') return;
      if (c.t !== 'rc') return visit(c, childPath);
      const loaded = (c.Data as { Rows?: { LoadedRows?: unknown } } | undefined)?.Rows?.LoadedRows;
      if (Array.isArray(loaded)) {
        out.push({ type: 'DataLoaded', formId, controlPath: childPath, currentRowOnly: false, rows: loaded.map((row, idx) => ({ DataRowInserted: [idx, row] })) });
      }
    });
  };
  visit(tree, 'server:');
  return out;
}

/**
 * An AL notification (`Notification.Send`, wire `nlc`) as the message the caller sees. BC adds it to
 * the root form of the page that sent it, a part's included, as a ChildInserted with PropertyName
 * "Notifications" (live cronus28, fixture page 50974) or, when the form is not observed yet, in the
 * form's own `Notifications` (decompiled LogicalControlSerializer.WriteNotifications).
 */
function notificationMessage(control: Record<string, unknown>): MessageToShowEvent {
  return {
    type: 'MessageToShow', formId: '', text: typeof control.Caption === 'string' ? control.Caption : '', messageType: 'Notification',
    actions: notificationButtons(control).map(b => b.caption), defaultAction: '',
  };
}

function inlineNotifications(tree: Record<string, unknown>): MessageToShowEvent[] {
  return Array.isArray(tree.Notifications)
    ? tree.Notifications.filter((n): n is Record<string, unknown> => !!n && typeof n === 'object').map(notificationMessage) : [];
}

/** An add-in argument's `Value` is JSON text; anything that does not parse is kept as is. */
function parseJsonText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export class EventDecoder {
  decode(handlers: unknown[]): BCEvent[] {
    const events: BCEvent[] = [];
    for (const handler of handlers) {
      if (!handler || typeof handler !== 'object') continue;
      const h = handler as { handlerType?: string; parameters?: unknown[] };
      if (!h.handlerType || !Array.isArray(h.parameters)) continue;
      try {
        switch (h.handlerType) {
          case HANDLER_TYPES.LogicalClientChange:
            events.push(...this.decodeLogicalClientChange(h.parameters));
            break;
          case HANDLER_TYPES.LogicalClientEventRaising:
            events.push(...this.decodeEventRaising(h.parameters));
            break;
          case HANDLER_TYPES.CallbackResponseProperties:
            events.push(...this.decodeCallbackResponseProperties(h.parameters));
            break;
          case HANDLER_TYPES.CachedSessionInit:
          case HANDLER_TYPES.SessionInit:
            events.push(...this.decodeSessionInfo(h.parameters));
            break;
        }
      } catch { /* malformed handler - skip */ }
    }
    return events;
  }

  private decodeLogicalClientChange(params: unknown[]): BCEvent[] {
    const events: BCEvent[] = [];
    const formId = params[0] as string;
    const changes = params[1] as unknown[];
    if (!formId || !Array.isArray(changes)) return events;

    for (const change of changes) {
      if (!change || typeof change !== 'object') continue;
      const c = change as Record<string, unknown>;
      const wireType = c.t as string;
      const resolved = resolveChangeType(wireType);
      const controlRef = c.ControlReference as { controlPath?: string; formId?: string | null } | undefined;
      const controlPath = controlRef?.controlPath ?? '';
      const refFormId = controlRef?.formId ? { refFormId: controlRef.formId } : {};

      switch (resolved) {
        case 'DataRefreshChange':
          events.push({ type: 'DataLoaded', formId, controlPath, currentRowOnly: (c.CurrentRowOnly as boolean) ?? false, rows: (c.RowChanges as unknown[]) ?? [], ...refFormId } satisfies DataLoadedEvent);
          break;
        case 'DataRowInserted':
        case 'DataRowUpdated': {
          // Top-level incremental row change: { t, ControlReference, "<t>": [index, { bookmark, cells }] }.
          // Verified from decompiled LogicalChangeSetSerializer (BC28): these are
          // emitted as top-level siblings on the delta path, not nested in a
          // DataRefreshChange. The payload key equals the (long) type name.
          const arr = (c[resolved] ?? c[wireType]) as unknown[] | undefined;
          if (Array.isArray(arr) && arr.length >= 2 && arr[1] && typeof arr[1] === 'object') {
            const payload = arr[1] as Record<string, unknown>;
            events.push({
              type: 'RowDelta', formId, controlPath, ...refFormId,
              op: resolved === 'DataRowInserted' ? 'insert' : 'update',
              bookmark: (payload['bookmark'] ?? payload['Bookmark'] ?? '') as string,
              index: typeof arr[0] === 'number' ? (arr[0] as number) : undefined,
              cells: (payload['cells'] ?? payload['Cells'] ?? {}) as Record<string, unknown>,
            } satisfies RowDeltaEvent);
          }
          break;
        }
        case 'DataRowRemoved': {
          // Removal is identified by bookmark only (no index). Wire: { t, ControlReference, Bookmark }.
          const bookmark = (c.Bookmark ?? c.bookmark) as string | undefined;
          if (bookmark) {
            events.push({ type: 'RowDelta', formId, controlPath, op: 'remove', bookmark, ...refFormId } satisfies RowDeltaEvent);
          }
          break;
        }
        case 'DataRowPropertyChange':
          // Intentionally ignored. Verified from decompiled BC28
          // (LogicalControlDataObserver.OnRowEntryPropertyChanged): this change
          // only ever carries a row-level Selected/Expanded/Draft boolean, never
          // a cell value (cell changes arrive as DataRowUpdated). The row model
          // ({ bookmark, cells }) tracks none of those, so there is nothing to
          // apply — decoding it as a cell would corrupt cells with a bogus key.
          break;
        case 'PropertyChanges':
          events.push({
            type: 'PropertyChanged', formId, controlPath, changes: (c.Changes as Record<string, unknown>) ?? {},
            ...(typeof c.Bookmark === 'string' && c.Bookmark ? { rowBookmark: c.Bookmark } : {}),
            ...refFormId,
          } satisfies PropertyChangedEvent);
          break;
        case 'PropertyChange': {
          const propName = c.PropertyName as string;
          if (propName) {
            events.push({ type: 'PropertyChanged', formId, controlPath, changes: { [propName]: c.PropertyValue }, ...refFormId } satisfies PropertyChangedEvent);
          }
          break;
        }
        case 'DataRowBookmarkChange':
          // A row re-key: Value = new key, PreviousValue = old key (decompiled
          // LogicalChangeSetSerializer; there is no Bookmark property).
          if (typeof c.Value === 'string' && typeof c.PreviousValue === 'string' && c.Value !== c.PreviousValue) {
            events.push({ type: 'BookmarkChanged', formId, controlPath, bookmark: c.Value, previousBookmark: c.PreviousValue, ...refFormId } satisfies BookmarkChangedEvent);
          }
          break;
        case 'ChildInserted': {
          const control = c.ControlInserted;
          if (typeof c.Index === 'number' && control && typeof control === 'object') {
            const notification = c.PropertyName === 'Notifications';
            events.push({ type: 'ControlInserted', formId, controlPath, index: c.Index, control: control as Record<string, unknown>, ...(notification ? { notification } : {}), ...refFormId } satisfies ControlInsertedEvent);
            if (notification) events.push(notificationMessage(control as Record<string, unknown>));
          }
          break;
        }
        case 'ChildRemoved':
          if (typeof c.Index === 'number') {
            events.push({ type: 'ControlRemoved', formId, controlPath, index: c.Index, ...(c.PropertyName === 'Notifications' ? { notification: true as const } : {}), ...refFormId } satisfies ControlRemovedEvent);
          }
          break;
        case 'MethodInvoked':
          if (typeof c.MethodName === 'string') {
            const args = Array.isArray(c.Arguments) ? c.Arguments.map(a => parseJsonText((a as { Value?: unknown })?.Value)) : [];
            events.push({ type: 'AddInCalled', formId, controlPath, method: c.MethodName, args, ...refFormId } satisfies AddInCalledEvent);
          }
          break;
      }
    }
    return events;
  }

  private decodeEventRaising(params: unknown[]): BCEvent[] {
    const events: BCEvent[] = [];
    const eventName = params[0] as string;
    const eventData = (params[1] ?? {}) as Record<string, unknown>;

    switch (eventName) {
      case SESSION_EVENTS.FormToShow:
        events.push({ type: 'FormCreated', formId: (eventData.ServerId ?? eventData.formId ?? eventData.FormId ?? '') as string, parentFormId: (eventData.ParentForm ?? eventData.parentForm) as string | undefined, isReload: (eventData.IsReload ?? false) as boolean, controlTree: eventData } satisfies FormCreatedEvent);
        events.push(...inlineNotifications(eventData));
        break;
      case SESSION_EVENTS.DialogToShow: {
        const dialogFormId = (eventData.ServerId ?? eventData.formId ?? eventData.FormId ?? '') as string;
        events.push({ type: 'DialogOpened', formId: dialogFormId, ownerFormId: (eventData.OwnerForm ?? eventData.ownerForm) as string | undefined, controlTree: withDialogHint(eventData) } satisfies DialogOpenedEvent);
        events.push(...inlineRows(dialogFormId, eventData), ...inlineNotifications(eventData));
        break;
      }
      case SESSION_EVENTS.LookupFormReady: {
        // LookupFormReady: params[1] is the raw lf JSON of the lookup form.
        // Emit FormCreated so BCSession.updateFormTracking tracks the lookup
        // form's ServerId in _openFormIds, enabling LookupCancel to include
        // it in the openFormIds array of subsequent requests.
        // Reference: live-verified design: docs/superpowers/plans/2026-06-20-bc-lookup-tool.md
        events.push({
          type: 'FormCreated',
          formId: (eventData.ServerId ?? '') as string,
          parentFormId: undefined,
          isReload: false,
          controlTree: eventData,
        } satisfies FormCreatedEvent);
        events.push(...inlineNotifications(eventData));
        break;
      }
      case SESSION_EVENTS.MessageToShow: {
        // Non-modal toast: AL Message(), license-expiry warnings, etc.
        // Wire: params[1] = { Text, Type?, Actions?, DefaultAction?, AutomationId? }
        // Reference: LogicalMessageSerializer.Write() (decompiled
        //   Microsoft.Dynamics.Framework.UI.Client), confirmed via live BC28 probe.
        const rawActions = eventData.Actions as string[] | undefined;
        const rawDefault = eventData.DefaultAction as string | undefined;
        events.push({
          type: 'MessageToShow',
          formId: '',
          text: (eventData.Text as string | undefined) ?? '',
          messageType: normalizeMessageType(eventData.Type),
          actions: rawActions ?? ['Ok'],
          defaultAction: rawDefault ?? 'Ok',
          automationId: eventData.AutomationId as string | undefined,
        } satisfies MessageToShowEvent);
        break;
      }
      case SESSION_EVENTS.UriToShow: {
        // Download/view URI delivered inline in the invoke callback response.
        // params[0]="UriToShow", params[1]=relativeUrl, params[2]=style.
        // Style: "0"=View, "1"=Download, "2"=Print.
        // Reference: ResponseManager.RegisterUriToShowEvents (decompiled
        //   Microsoft.Dynamics.Framework.UI.Web). Verified from live BC28 wire
        //   capture (2026-06-15): Trial Balance PDF, DynamicFileHandler.axd.
        const relativeUrl = params[1] as string | undefined;
        const style = params[2] as string | undefined;
        if (relativeUrl) {
          events.push({
            type: 'FileDownloadReady',
            formId: '',
            relativeUrl,
            style: style ?? '1',
          } satisfies FileDownloadReadyEvent);
        }
        break;
      }
    }
    return events;
  }

  private decodeCallbackResponseProperties(params: unknown[]): BCEvent[] {
    const data = params[0] as Record<string, unknown> | undefined;
    if (!data) return [];
    const completed = (data.CompletedInteractions ?? []) as Array<Record<string, unknown>>;
    return [{ type: 'InvokeCompleted', sequenceNumber: (data.SequenceNumber as number) ?? 0, completedInteractions: completed.map(ci => ({ invocationId: (ci.InvocationId as string) ?? '', durationMs: (ci.Duration as number) ?? 0, result: ci.Result })) } satisfies InvokeCompletedEvent];
  }

  private decodeSessionInfo(params: unknown[]): BCEvent[] {
    return [{ type: 'SessionInfo', formId: '', sessionData: params[0] } satisfies SessionInfoEvent];
  }
}
