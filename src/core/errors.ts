export abstract class BCError extends Error {
  public readonly code: string;
  public readonly timestamp: Date;
  public readonly context?: Record<string, unknown>;
  /** True when resolving this error requires the user to complete a sign-in
   * flow. Set on the subclass, so a new sign-in-flow error class carries its
   * own HTTP-401 classification instead of needing registration in a
   * hand-maintained code list elsewhere. */
  public readonly authRequired: boolean = false;
  protected constructor(message: string, code: string, context?: Record<string, unknown>) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.timestamp = new Date();
    this.context = context;
    Object.setPrototypeOf(this, new.target.prototype);
  }
  public toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, timestamp: this.timestamp.toISOString(), context: this.context };
  }
}
export class ConnectionError extends BCError {
  public readonly status?: number;
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'CONNECTION_ERROR', context);
    this.status = typeof context?.status === 'number' ? context.status : undefined;
  }
}
export class AuthenticationError extends BCError {
  public override readonly authRequired = true;
  constructor(message: string, context?: Record<string, unknown>) { super(message, 'AUTHENTICATION_ERROR', context); }
}

export class SignInRequiredError extends BCError {
  public override readonly authRequired = true;
  public readonly openedWindow: boolean;
  public readonly reason: string;
  constructor(message: string, opts: { openedWindow: boolean; reason: string }) {
    super(message, 'SIGN_IN_REQUIRED', opts);
    this.openedWindow = opts.openedWindow;
    this.reason = opts.reason;
  }
}

export interface UrlElicitation {
  mode: 'url';
  elicitationId: string;
  url: string;
  message: string;
}

export class UrlElicitationRequiredError extends BCError {
  public override readonly authRequired = true;
  public readonly elicitations: UrlElicitation[];
  constructor(elicitations: UrlElicitation[], message = 'This request requires sign-in in the browser window.') {
    super(message, 'URL_ELICITATION_REQUIRED');
    this.elicitations = elicitations;
  }
  public override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), elicitations: this.elicitations };
  }
}

// Deliberately NOT authRequired: OAUTH_NOT_CONFIGURED means BC_CLIENT_ID is
// missing from the server environment — a config problem no user sign-in can
// resolve, so an HTTP 401 would send clients into a pointless sign-in loop.
export class OAuthNotConfiguredError extends BCError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'OAUTH_NOT_CONFIGURED', context);
  }
}

/**
 * A device-code sign-in is in flight: the user must open the verification
 * URL and enter the code, then retry the tool. The message carries the URL
 * and code so the MCP client can show them in chat — the MCP server has no
 * interactive terminal, so stderr never reaches the user.
 */
export class DeviceLoginRequiredError extends BCError {
  public override readonly authRequired = true;
  public readonly verificationUri: string;
  public readonly userCode: string;
  public readonly expiresAt: number;
  constructor(verificationUri: string, userCode: string, expiresAt: number) {
    super(
      `Sign in to Business Central: open ${verificationUri} and enter code ${userCode}. `
      + `The code expires in about ${Math.max(1, Math.round((expiresAt - Date.now()) / 60_000))} minutes. `
      + 'Retry this tool after signing in.',
      'DEVICE_LOGIN_REQUIRED',
      { verificationUri, userCode, expiresAt },
    );
    this.verificationUri = verificationUri;
    this.userCode = userCode;
    this.expiresAt = expiresAt;
  }
}
export class TimeoutError extends BCError {
  constructor(message: string, context?: Record<string, unknown>) { super(message, 'TIMEOUT_ERROR', context); }
}
export class AbortedError extends BCError {
  constructor(message: string, context?: Record<string, unknown>) { super(message, 'ABORTED_ERROR', context); }
}
export class ProtocolError extends BCError {
  constructor(message: string, context?: Record<string, unknown>, code: string = 'PROTOCOL_ERROR') { super(message, code, context); }
}
export class SessionLostError extends BCError {
  public readonly impactedPageContextIds: string[];
  public readonly reconnectFailed: boolean;
  /** The company the new session is in, when known. */
  public readonly company: string | undefined;
  /** The company of the lost session, set only when switching back to it failed. */
  public readonly previousCompany: string | undefined;
  constructor(message: string, impactedPageContextIds: string[], options?: { reconnectFailed?: boolean; company?: string; previousCompany?: string }) {
    super(message, 'SESSION_LOST');
    this.impactedPageContextIds = impactedPageContextIds;
    this.reconnectFailed = options?.reconnectFailed ?? false;
    this.company = options?.company;
    this.previousCompany = options?.previousCompany;
  }
}
/**
 * Thrown when bc-mcp detected a `LogicalModalityViolationException` and the
 * automatic modal-stack reconciliation could not clear it (Abort failed, or
 * the violation persisted after retry). The session is killed and recreated
 * by the SessionManager -- page contexts are invalidated, callers must re-open
 * any pages.
 */
export class ModalReconcileError extends ProtocolError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context, 'MODAL_RECONCILE_ERROR');
  }
}
export class InputValidationError extends BCError {
  public readonly fieldErrors: Array<{ path: string; message: string }>;
  constructor(fieldErrors: Array<{ path: string; message: string }>) {
    super(`Input validation failed: ${fieldErrors.map(e => `${e.path}: ${e.message}`).join(', ')}`, 'INPUT_VALIDATION_ERROR');
    this.fieldErrors = fieldErrors;
  }
}
/**
 * Returned by bc_open_page when the requested page is a CardPart that BC
 * delivers as a server stub when opened standalone. Detection: pageType is
 * `CardPart` AND the root form has zero captioned fields AND zero cuegroup
 * tiles (cue-only CardParts like Activities are NOT stubs and pass through).
 * The caller should reach the part through its host form (a Role Center or
 * another page that embeds it).
 *
 * Verified-non-reproducing on stock BC28 (pages 1310, 9061, 9152 all return
 * full content). Reproduces on some vertical-app environments per limits.md #1.
 */
export class CardPartStubError extends ProtocolError {
  constructor(message: string, context: { pageId: string; hostHint: string }) {
    super(message, context, 'CARDPART_STUB');
  }
}

/**
 * Local "not found / not allowed" answers. Nothing was sent to BC, so none of them is an
 * ambiguous failure: no replaySafe:false stamp, and the replay gate frees the operationId.
 */
export class PageContextNotFoundError extends ProtocolError {
  constructor(public readonly pageContextId: string) {
    super(`Page context not found: ${pageContextId}`, undefined, 'PAGE_CONTEXT_NOT_FOUND');
  }
}

export class ActionNotFoundError extends ProtocolError {
  public readonly availableActions?: string[];
  public readonly availableCues?: string[];
  public readonly foundInSection?: string;
  constructor(message: string, opts: { availableActions?: string[]; availableCues?: string[]; foundInSection?: string }) {
    super(message, undefined, 'ACTION_NOT_FOUND');
    this.availableActions = opts.availableActions;
    this.availableCues = opts.availableCues;
    this.foundInSection = opts.foundInSection;
  }
}

/** BC reports the action Enabled=false (e.g. while the page holds a rejected value): invoking it would be a silent no-op. */
export class ActionDisabledError extends ProtocolError {
  constructor(public readonly action: string, message = `Action is disabled: ${action}`) {
    super(message, undefined, 'ACTION_DISABLED');
  }
}

/**
 * The dialog to answer has another dialog open on top of it. This rule is ours and stricter
 * than BC's: the web client's verifier is built with `isDialogOwnerExempt: true`
 * (`WebLogicalModalityVerifierFactory`), so BC also accepts input on the root form that owns
 * the top dialog (`LogicalModalityVerifier.IsUnderModalForm`). Any other form under a modal
 * raises `LogicalModalityViolationException`, whose recovery closes the dialogs above it and
 * can reset the session (hit live). Owners are not tracked here, so every dialog under
 * another is refused, nothing sent.
 */
export class DialogNotOnTopError extends ProtocolError {
  constructor(public readonly dialogFormId: string, public readonly topDialogFormId: string) {
    super(
      `Dialog ${dialogFormId} cannot be answered yet: dialog ${topDialogFormId} is open on top of it. Answer ${topDialogFormId} first (it is in the dialogsOpened of your last call), then this one. Nothing was sent.`,
      undefined, 'DIALOG_NOT_ON_TOP',
    );
  }
}

/**
 * The dialog to answer is not open: it was answered already, BC closed it with its page, or the
 * id is wrong. Refused here because BC does not just reject it: after InvokeAction on a form it
 * no longer has, it opens later lookups of the session already closed (live BC 29.0). `close` is
 * not refused: BC ignores a CloseForm on such a form.
 */
export class DialogNotOpenError extends ProtocolError {
  constructor(public readonly dialogFormId: string) {
    super(
      `Dialog ${dialogFormId} is not open: it was already answered or closed, or the id is wrong. Nothing was sent.`,
      undefined, 'DIALOG_NOT_OPEN',
    );
  }
}

export class SectionNotFoundError extends ProtocolError {
  constructor(message: string, public readonly availableSections: string[]) {
    super(message, undefined, 'SECTION_NOT_FOUND');
  }
}

export class TabNotFoundError extends ProtocolError {
  constructor(public readonly tab: string, public readonly availableTabs: string[]) {
    super(`Tab '${tab}' not found.`, undefined, 'TAB_NOT_FOUND');
  }
}

/**
 * The page opened on another record than the bookmark names. BC does that, with a plain message and
 * no error, for a record that does not exist or that the page's own filters leave out (a Sales
 * Quote on page 42), and AL may move the page in OnOpenPage. The page was closed again.
 */
export class RecordNotFoundError extends ProtocolError {
  constructor(public readonly pageId: string, public readonly bookmark: string, public readonly bcText?: string) {
    super(
      `The record of bookmark ${bookmark} is not available on page ${pageId} (deleted, or not one this page shows): BC showed another record instead, and that page was closed.${bcText ? ` BC says: ${bcText}` : ''}`,
      undefined, 'RECORD_NOT_FOUND',
    );
  }
}

/** A field (card) or column (list) caption that the section does not have. */
export class FieldNotFoundError extends ProtocolError {
  public readonly availableFields?: string[];
  public readonly availableColumns?: string[];
  constructor(message: string, opts: { availableFields?: string[]; availableColumns?: string[] }) {
    super(message, undefined, 'FIELD_NOT_FOUND');
    this.availableFields = opts.availableFields;
    this.availableColumns = opts.availableColumns;
  }
}

/**
 * keyBy 'designName': the name matches several controls, so nothing is guessed and nothing was
 * sent (AL does not stop two controls of a page from sharing a name once extensions merge).
 */
export class AmbiguousFieldError extends ProtocolError {
  constructor(name: string, public readonly candidates: Array<{ caption: string; controlPath: string }>) {
    super(
      `'${name}' names ${candidates.length} controls (${candidates.map(c => c.controlPath).join(', ')}), so nothing was sent. Pass a controlPath where one is accepted, or repeat the call without keyBy, naming the control by its caption.`,
      undefined, 'AMBIGUOUS_FIELD',
    );
  }
}

/** No control add-in in the section matches the name. */
export class AddInNotFoundError extends ProtocolError {
  constructor(message: string, public readonly availableAddIns: string[]) {
    super(message, undefined, 'ADDIN_NOT_FOUND');
  }
}

/** OpenForm answered NavPageBuildErrorException "The metadata object Page N was not found". */
export class PageNotFoundError extends ProtocolError {
  constructor(public readonly pageId: string, detail?: string) {
    super(`Page ${pageId} does not exist or you lack permission to open it.${detail ? ` BC: ${detail}` : ''}`, undefined, 'PAGE_NOT_FOUND');
  }
}

/** bc_run_tests: page 130455 "Command Line Test Tool" (Microsoft's Test Runner app) is not available. */
export class TestRunnerNotInstalledError extends ProtocolError {
  constructor(message: string) {
    super(message, undefined, 'TEST_RUNNER_NOT_INSTALLED');
  }
}

/**
 * Thrown when BC rejects a SaveValue due to field-level validation.
 * Maps to BC `ValidationResults` with Severity='Error' in PropertyChanged events.
 * Use `fieldErrors` to surface per-field messages to the MCP caller.
 */
export interface FieldError {
  field?: string;
  controlPath?: string;
  description: string;
  descriptionShort?: string | null;
}

export class BusinessValidationError extends BCError {
  /** `field` is the control's caption when known; `controlPath` is BC's OriginatingControl path. */
  public readonly fieldErrors: FieldError[];
  constructor(fieldErrors: FieldError[]) {
    super(fieldErrors.map(e => e.description).join('; '), 'VALIDATION_ERROR');
    this.fieldErrors = fieldErrors;
  }
  public override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), fieldErrors: this.fieldErrors };
  }
}

/**
 * Thrown when BC raises a non-validation business error via MessageToShow
 * (messageType='Error'|'Fatal') or an ErrorDialog (MappingHint='ErrorDialog').
 * `source` tells the caller which channel surfaced the error.
 */
export class BusinessError extends BCError {
  public readonly bcText: string;
  public readonly severity: string;
  public readonly source: 'message' | 'dialog' | 'errorMessages' | 'result';
  constructor(opts: { bcText: string; severity: string; source: 'message' | 'dialog' | 'errorMessages' | 'result' }) {
    super(opts.bcText, 'BUSINESS_ERROR');
    this.bcText = opts.bcText;
    this.severity = opts.severity;
    this.source = opts.source;
  }
  public override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), bcText: this.bcText, severity: this.severity, source: this.source };
  }
}

/**
 * Thrown (as an Err result) when a mutating operation is given an
 * `expectedStateVersion` that does not match the page context's current
 * generation. This means the page state drifted (async Message events or a
 * sibling operation mutated the form) since the LLM last read it.
 *
 * The caller should re-read with bc_read_data to obtain the current
 * stateVersion, then retry.
 */
export class StaleContextError extends BCError {
  public readonly expectedGeneration: number;
  public readonly actualGeneration: number;
  constructor(expectedGeneration: number, actualGeneration: number, context?: Record<string, unknown>) {
    super(
      `Page state changed since last read: expectedStateVersion=${expectedGeneration}, actual=${actualGeneration}. Re-read with bc_read_data to get the current stateVersion, then retry.`,
      'STALE_CONTEXT',
      context,
    );
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

/** Next step for a SESSION_LOST whose new session could not be put back in its company. */
export const OTHER_COMPANY_HINT = 'The session was reconnected in another company. Switch back with bc_switch_company, then re-open any pages with bc_open_page.';

/**
 * The REST next step for both cases above and below: REST has no route that switches company, and
 * the HTTP server's MCP endpoint shares its session.
 */
export const REST_OTHER_COMPANY_HINT = 'REST has no route to switch company. Call the MCP tool bc_switch_company on this same server (POST /mcp), with previousCompany to go back or company to stay, or restart the server, which then opens the user\'s default company. Then open your pages again (POST /api/v1/pages/open).';

/** Refused locally: a reconnect could not go back to the lost session's company, and no company was chosen since. */
export class CompanyNotRestoredError extends BCError {
  constructor(public readonly company: string, public readonly previousCompany: string) {
    super(
      `Nothing was sent: after a reconnect the session is in company "${company}", not in "${previousCompany}" as before. Call bc_switch_company first, with "${previousCompany}" to go back or "${company}" to stay.`,
      'COMPANY_NOT_RESTORED',
    );
  }
}

/** Next step for a bookmark refused locally (`sent: false`): nothing reached BC, so the session and page are intact. */
export const LOCAL_BOOKMARK_HINT = 'Nothing was sent and the page is still open. Take a bookmark from the section\'s current rows (bc_read_data), or address the row by rowIndex, then call again.';

export class InvalidBookmarkError extends BCError {
  public readonly bookmark: string;
  /** False when we refused the bookmark and it never reached BC: the session and its pages are intact. */
  public readonly sent: boolean;
  /** The next step for a local refusal, when LOCAL_BOOKMARK_HINT (a page section's rows) does not fit. */
  public readonly hint?: string;
  /** `local` replaces the message and hint of a local refusal (`sent` false) for rows that are not a page section's. */
  constructor(bookmark: string, context?: Record<string, unknown>, sent = true, local?: { message: string; hint: string }) {
    super(
      sent
        ? `Bookmark "${bookmark}" is no longer in BC's loaded rows. BC ends the session on this error, so the next call starts a new one and every open page closes. Reopen the page with bc_open_page, read it with bc_read_data to get current bookmarks, then retry.`
        : local?.message ?? `Bookmark "${bookmark}" is not among the rows this server holds for the section, so nothing was sent and the session and its pages are intact. A filter or sort replaces the rows, and a new line's DraftRecord bookmark is replaced once BC inserts the line. Use a bookmark from the section's current rows (bc_read_data), or address the row by rowIndex.`,
      'INVALID_BOOKMARK',
      context,
    );
    this.bookmark = bookmark;
    this.sent = sent;
    if (!sent && local) this.hint = local.hint;
  }
}

/**
 * Returned when a multi-row selection is applied to an action that Business
 * Central disables for multiple records on this page. BC computes action
 * enablement server-side (decompiled `ActionControl.Enabled` = `Action.CanInvoke`)
 * and pushes an `Enabled=false` PropertyChanged after the selection — the same
 * signal the web client uses to grey out the button. Verified live: the Customer
 * list (page 22) keeps Delete enabled for a single row but disables it once
 * 2+ rows are selected, whereas setup lists (Payment Terms, Countries/Regions)
 * keep it enabled. Detecting this replaces the old silent no-op (BC ignores an
 * invoke of a disabled action, so the action returned success with no deletion).
 */
export class MultiRowActionUnavailableError extends BCError {
  public readonly actionName: string;
  public readonly selectionCount: number;
  constructor(actionName: string, selectionCount: number, context?: Record<string, unknown>) {
    super(
      `Business Central disables '${actionName}' for a ${selectionCount}-row selection on this page. ` +
        `Some pages (e.g. the Customer list) forbid multi-record ${actionName.toLowerCase()}. ` +
        `Retry with a single bookmark, or perform the action one row at a time.`,
      'MULTI_ROW_ACTION_UNAVAILABLE',
      context,
    );
    this.actionName = actionName;
    this.selectionCount = selectionCount;
  }
}

export class ConfigError extends BCError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'CONFIG_ERROR', context);
  }
}

/**
 * Thrown when a company switch targets a company BC cannot open -- an unknown
 * name, a wrong-case name (OpenSession company matching is case-SENSITIVE), or
 * one the user cannot access. BC reports this as
 * `NavWebFailedOpenCompanyException` ("The company ... does not exist."). The
 * session is left on its current company; nothing was switched.
 */
export class CompanyNotFoundError extends BCError {
  public readonly companyName: string;
  constructor(companyName: string, context?: Record<string, unknown>) {
    super(
      `Cannot switch to company "${companyName}": it does not exist or is not accessible. ` +
        `Company names are case-sensitive; use the exact name from bc_list_companies.`,
      'COMPANY_NOT_FOUND',
      context,
    );
    this.companyName = companyName;
  }
}

/**
 * BC's native MCP server (BC 29+, `{odataUrl}/mcp`) cannot serve a tool: the
 * endpoint is missing (BC < 29, or `McpServicesEnabled` / `ODataServicesEnabled`
 * off), the "MCP Server" Copilot capability is off (HTTP 412, `McpFeatureGate`),
 * or the MCP configuration does not enable that tool family, so BC never lists
 * it ("Data Query Tools" = `EnableAlQueryTools`, API tools = `EnableApiTools`).
 */
export type BCMcpUnavailableReason = 'endpoint-missing' | 'endpoint-unreachable' | 'mcp-disabled' | 'no-configuration' | 'tools-disabled';
export class BCMcpUnavailableError extends BCError {
  public readonly reason: BCMcpUnavailableReason;
  constructor(message: string, reason: BCMcpUnavailableReason, context?: Record<string, unknown>) {
    super(message, 'BC_MCP_UNAVAILABLE', { ...context, reason });
    this.reason = reason;
  }
}

/**
 * BC's API action tools answered with an error: an unknown action, invalid
 * parameters, or the OData error of the underlying API call (e.g.
 * `Request_EntityChanged` for a stale `If-Match` etag). Definite: BC did not
 * apply the call.
 */
export class ApiActionError extends BCError {
  /** BC's OData error code, e.g. `Request_EntityChanged`, `BadRequest_ResourceNotFound`. */
  public readonly odataCode?: string;
  constructor(message: string, context?: Record<string, unknown> & { odataCode?: string }) {
    super(message, 'API_ACTION_ERROR', context);
    this.odataCode = context?.odataCode;
  }
}

/**
 * BC's data query tool answered with `isError`: an AL compile error, an
 * unknown table id, a query shape that cannot paginate, a failed execution.
 * The message is BC's own text (compile errors carry AL diagnostics).
 */
export class DataQueryError extends BCError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'DATA_QUERY_ERROR', context);
  }
}

const ERROR_HINTS: Record<string, string> = {
  VALIDATION_ERROR: 'BC rejected the value, but it stays on the page: BC disables most actions and asks to discard on close until you write a valid value with bc_write_data, or close the page and answer the discard confirm "yes".',
  PAGE_CONTEXT_NOT_FOUND: 'This pageContextId is closed or was dropped (e.g. after SESSION_LOST). Open the page again with bc_open_page.',
  ACTION_NOT_FOUND: 'Use one of availableActions (or availableCues), or pass the section named in foundInSection.',
  ACTION_DISABLED: 'BC has disabled this action: the page holds a rejected value (fix the field or discard it), or the action does not apply to this record or row. The same call will be refused again; change that first (bc_read_data shows the page), then call it once more.',
  DIALOG_NOT_ON_TOP: 'Answer the dialog named in topDialogFormId first (bc_respond_dialog with its formId), then retry this one.',
  DIALOG_NOT_OPEN: 'Do not retry. Use the formId of an open dialog from the dialogsOpened of your last call; if there was none, carry on, and read the page to see what the earlier answer did.',
  SECTION_NOT_FOUND: 'Use one of availableSections.',
  TAB_NOT_FOUND: 'Use one of availableTabs, or omit tab to read all fields.',
  PAGE_NOT_FOUND: 'Check the page ID, or find the page with bc_search_pages.',
  RECORD_NOT_FOUND: 'Check that the record exists and belongs on this page (e.g. a quote opens on page 41, not 42), or take a bookmark from a row of its list page.',
  FIELD_NOT_FOUND: 'Use a caption from availableFields / availableColumns (case-insensitive).',
  AMBIGUOUS_FIELD: 'Several controls share this name. Use a controlPath from candidates where the tool accepts one (fields do), or repeat the call without keyBy and name the control by its caption.',
  BUSINESS_ERROR: 'BC rejected the operation. Read the message, adjust inputs, and retry.',
  SESSION_LOST: 'The session was reconnected. Re-open any pages with bc_open_page, then retry.',
  COMPANY_NOT_RESTORED: 'Call bc_switch_company (names: bc_list_companies), re-open any pages with bc_open_page, then call again. If the session was lost during a change, switch to previousCompany and check that change with bc_get_operation first.',
  MODAL_RECONCILE_ERROR: 'A stuck modal was cleared by resetting the session. Re-open the page and retry.',
  TIMEOUT_ERROR: 'BC did not respond in time. Retry; if it persists the operation may be too heavy.',
  OPERATION_ID_REUSED: 'Generate a new operationId for a call with different arguments.',
  OPERATION_IN_DOUBT: 'Read the affected page/record to see whether the change landed, then act under a new operationId.',
  CARDPART_STUB: 'This page is a CardPart stub when opened standalone. See the hostHint in this error and open that host page instead.',
  STALE_CONTEXT: 'The page changed since you last read it (stateVersion mismatch). Re-read with bc_read_data to get the current stateVersion, then retry.',
  INVALID_BOOKMARK: 'The anchor bookmark is no longer loaded in BC, and BC ended the session. Reopen the page with bc_open_page, re-read it with bc_read_data and retry with a current bookmark.',
  MULTI_ROW_ACTION_UNAVAILABLE: 'This page disables the action for multiple selected rows. Retry with a single bookmark, or repeat the action per row.',
  COMPANY_NOT_FOUND: 'The target company does not exist or is not accessible. List valid names with bc_list_companies and retry with the exact (case-sensitive) name.',
  SIGN_IN_REQUIRED: 'Complete Microsoft sign-in in the window that opened (Authenticator number matching), then retry this tool. If no window appeared, run the MCP on a machine with a display or run `npx business-central-mcp login` with the same `STATE_DIR`.',
  OAUTH_NOT_CONFIGURED: 'On BC Online, bc_query, bc_data_* and bc_api_* need BC_CLIENT_ID set to a multi-tenant public Entra app (delegated user_impersonation); see docs/saas.md. If it is set, check the server logs. The page tools (bc_open_page, bc_read_data, bc_write_data, ...) use the web sign-in and do not need it.',
  DEVICE_LOGIN_REQUIRED: 'Show the user the sign-in URL and code from this message. After they complete sign-in, retry this tool — it picks up the pending sign-in automatically.',
  URL_ELICITATION_REQUIRED: 'The host must open the sign-in page. Retry the tool after completing sign-in.',
  BC_MCP_UNAVAILABLE: 'These tools need BC 29+ with the MCP Server enabled (Copilot & agent capabilities) and, in MCP Server Configuration, "Data Query Tools (Preview)" for bc_data_* or the API tools for bc_api_*. An admin has to change that in BC; bc_query still works for Standard API entities.',
  API_ACTION_ERROR: 'BC rejected the call. Check the action name with bc_api_search and its parameters with bc_api_describe. For Request_EntityChanged, re-read the record with bc_api_list and pass its current @odata.etag as If-Match.',
  DATA_QUERY_ERROR: 'BC rejected the request. For an AL compile error, check field names with bc_data_get_table_schema and fix the query text, then retry.',
  TEST_RUNNER_NOT_INSTALLED:'Install Microsoft\'s Test Runner app (part of the Test Framework, e.g. BcContainerHelper -includeTestToolkit), then retry.',
};

/**
 * Returns a short, actionable hint for an MCP caller given an error code.
 * Returns `undefined` for codes that have no registered hint (e.g. PROTOCOL_ERROR,
 * CONNECTION_ERROR) — callers should show the raw error message in that case.
 */
export function errorHint(code: string): string | undefined {
  return ERROR_HINTS[code];
}
