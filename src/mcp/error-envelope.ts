import {
  ToolboxError,
  errorBody,
  type ErrorBody,
  type ErrorDetails,
  type ErrorCategory,
} from '@sshadows/bc-toolbox-envelope';
import {
  errorHint,
  SessionLostError,
  CompanyNotRestoredError,
  BusinessValidationError,
  BusinessError,
  CardPartStubError,
  StaleContextError,
  InvalidBookmarkError,
  LOCAL_BOOKMARK_HINT,
  OTHER_COMPANY_HINT,
  MultiRowActionUnavailableError,
  SignInRequiredError,
  DeviceLoginRequiredError,
  ConnectionError,
  BCMcpUnavailableError,
  ApiActionError,
  ActionNotFoundError,
  ActionDisabledError,
  DialogNotOnTopError,
  DialogNotOpenError,
  SectionNotFoundError,
  TabNotFoundError,
  PageNotFoundError,
  RecordNotFoundError,
  FieldNotFoundError,
  AmbiguousFieldError,
  AddInNotFoundError,
} from '../core/errors.js';

/**
 * The BC-specific error codes that are NOT folded into a Toolbox core code.
 * This is the exact argument to `errorBodySchema(...)` in the contract test:
 * the body the server EMITS must carry a code in `core ∪ BC_EXTENSION_CODES`.
 */
export const BC_EXTENSION_CODES = [
  'VALIDATION_ERROR',
  'BUSINESS_ERROR',
  'SESSION_LOST',
  'COMPANY_NOT_RESTORED',
  'MODAL_RECONCILE_ERROR',
  'CARDPART_STUB',
  'STALE_CONTEXT',
  'INVALID_BOOKMARK',
  'MULTI_ROW_ACTION_UNAVAILABLE',
  'SIGN_IN_REQUIRED',
  'OAUTH_NOT_CONFIGURED',
  'DEVICE_LOGIN_REQUIRED',
  'ABORTED_ERROR',
  'OPERATION_ID_REUSED',
  'OPERATION_IN_DOUBT',
  'TEST_RUNNER_NOT_INSTALLED',
  'BC_MCP_UNAVAILABLE',
  'DATA_QUERY_ERROR',
  'API_ACTION_ERROR',
  'PAGE_CONTEXT_NOT_FOUND',
  'ACTION_NOT_FOUND',
  'ACTION_DISABLED',
  'DIALOG_NOT_ON_TOP',
  'DIALOG_NOT_OPEN',
  'SECTION_NOT_FOUND',
  'TAB_NOT_FOUND',
  'PAGE_NOT_FOUND',
  'RECORD_NOT_FOUND',
  'FIELD_NOT_FOUND',
  'AMBIGUOUS_FIELD',
  'ADDIN_NOT_FOUND',
] as const;

interface Rule {
  code: string;
  category: ErrorCategory;
  retryable: boolean;
}

/**
 * Maps a BCError's original UPPER_SNAKE code to the code/category/retryable the
 * envelope emits. A code is folded to a Toolbox CORE code only when it is an
 * exact cross-tool synonym with no server-specific payload to preserve;
 * otherwise the original code is kept as an extension code (so a registered
 * `errorHint` and any caller that branches on the code still work).
 */
const RULES: Record<string, Rule> = {
  INPUT_VALIDATION_ERROR: { code: 'INVALID_ARGUMENT', category: 'validation', retryable: false },
  CONNECTION_ERROR: { code: 'ENDPOINT_UNREACHABLE', category: 'network', retryable: true },
  AUTHENTICATION_ERROR: { code: 'AUTHENTICATION_FAILED', category: 'auth', retryable: false },
  TIMEOUT_ERROR: { code: 'TIMEOUT', category: 'network', retryable: true },
  CONFIG_ERROR: { code: 'CONFIGURATION_ERROR', category: 'configuration', retryable: false },
  PROTOCOL_ERROR: { code: 'PROTOCOL_ERROR', category: 'protocol', retryable: false },
  COMPANY_NOT_FOUND: { code: 'NOT_FOUND', category: 'validation', retryable: false },
  VALIDATION_ERROR: { code: 'VALIDATION_ERROR', category: 'validation', retryable: false },
  BUSINESS_ERROR: { code: 'BUSINESS_ERROR', category: 'server', retryable: false },
  SESSION_LOST: { code: 'SESSION_LOST', category: 'state', retryable: true },
  COMPANY_NOT_RESTORED: { code: 'COMPANY_NOT_RESTORED', category: 'state', retryable: false },
  PAGE_CONTEXT_NOT_FOUND: { code: 'PAGE_CONTEXT_NOT_FOUND', category: 'state', retryable: false },
  ACTION_NOT_FOUND: { code: 'ACTION_NOT_FOUND', category: 'validation', retryable: false },
  ACTION_DISABLED: { code: 'ACTION_DISABLED', category: 'state', retryable: false },
  DIALOG_NOT_ON_TOP: { code: 'DIALOG_NOT_ON_TOP', category: 'state', retryable: false },
  DIALOG_NOT_OPEN: { code: 'DIALOG_NOT_OPEN', category: 'state', retryable: false },
  SECTION_NOT_FOUND: { code: 'SECTION_NOT_FOUND', category: 'validation', retryable: false },
  TAB_NOT_FOUND: { code: 'TAB_NOT_FOUND', category: 'validation', retryable: false },
  PAGE_NOT_FOUND: { code: 'PAGE_NOT_FOUND', category: 'validation', retryable: false },
  RECORD_NOT_FOUND: { code: 'RECORD_NOT_FOUND', category: 'validation', retryable: false },
  FIELD_NOT_FOUND: { code: 'FIELD_NOT_FOUND', category: 'validation', retryable: false },
  AMBIGUOUS_FIELD: { code: 'AMBIGUOUS_FIELD', category: 'validation', retryable: false },
  ADDIN_NOT_FOUND: { code: 'ADDIN_NOT_FOUND', category: 'validation', retryable: false },
  MODAL_RECONCILE_ERROR: { code: 'MODAL_RECONCILE_ERROR', category: 'state', retryable: true },
  CARDPART_STUB: { code: 'CARDPART_STUB', category: 'state', retryable: false },
  STALE_CONTEXT: { code: 'STALE_CONTEXT', category: 'state', retryable: true },
  INVALID_BOOKMARK: { code: 'INVALID_BOOKMARK', category: 'state', retryable: true },
  MULTI_ROW_ACTION_UNAVAILABLE: { code: 'MULTI_ROW_ACTION_UNAVAILABLE', category: 'validation', retryable: false },
  SIGN_IN_REQUIRED: { code: 'SIGN_IN_REQUIRED', category: 'auth', retryable: true },
  OAUTH_NOT_CONFIGURED: { code: 'OAUTH_NOT_CONFIGURED', category: 'configuration', retryable: false },
  DEVICE_LOGIN_REQUIRED: { code: 'DEVICE_LOGIN_REQUIRED', category: 'auth', retryable: true },
  ABORTED_ERROR: { code: 'ABORTED_ERROR', category: 'server', retryable: true },
  OPERATION_ID_REUSED: { code: 'OPERATION_ID_REUSED', category: 'validation', retryable: false },
  OPERATION_IN_DOUBT: { code: 'OPERATION_IN_DOUBT', category: 'state', retryable: false },
  TEST_RUNNER_NOT_INSTALLED: { code: 'TEST_RUNNER_NOT_INSTALLED', category: 'configuration', retryable: false },
  BC_MCP_UNAVAILABLE: { code: 'BC_MCP_UNAVAILABLE', category: 'configuration', retryable: false },
  // BC rejected the request (AL compile error, unknown table, ...): fix the input.
  DATA_QUERY_ERROR: { code: 'DATA_QUERY_ERROR', category: 'validation', retryable: false },
  // BC rejected an API action (unknown action, bad parameters, OData error such
  // as a stale If-Match etag): definite, nothing was applied.
  API_ACTION_ERROR: { code: 'API_ACTION_ERROR', category: 'validation', retryable: false },
};

const FALLBACK: Rule = { code: 'INTERNAL_ERROR', category: 'internal', retryable: false };

/** nextSteps fallback for core codes that carry no registered errorHint. */
const DEFAULT_NEXT: Record<string, string> = {
  INVALID_ARGUMENT: 'Fix the arguments and call the tool again.',
  ENDPOINT_UNREACHABLE: 'Check the BC endpoint is reachable, then retry.',
  AUTHENTICATION_FAILED: 'Check the BC credentials/config, then retry.',
  CONFIGURATION_ERROR: 'Fix the server configuration, then retry.',
  PROTOCOL_ERROR: 'Retry; if it persists, capture the frame and file an issue.',
  NOT_FOUND: 'The target does not exist or is not accessible. Verify the identifier and retry.',
  ABORTED_ERROR: 'The operation was aborted; the change may or may not have landed. Read the record back, then retry under a new operationId.',
  INTERNAL_ERROR: 'Unexpected server error. Retry; if it persists, check the server logs.',
};

/** Structured extras pulled off a rich BCError (lists stay arrays, records stay objects). */
function detailsFor(e: unknown): ErrorDetails {
  const d: ErrorDetails = {};
  if (e instanceof SessionLostError) {
    d.impactedPageContextIds = [...e.impactedPageContextIds];
    d.reconnectFailed = e.reconnectFailed;
    if (e.company !== undefined) d.company = e.company;
    if (e.previousCompany !== undefined) d.previousCompany = e.previousCompany;
  } else if (e instanceof CompanyNotRestoredError) {
    d.company = e.company;
    d.previousCompany = e.previousCompany;
  } else if (e instanceof BusinessValidationError) {
    d.fieldErrors = e.fieldErrors.map(f => ({
      ...(f.field ? { field: f.field } : {}),
      ...(f.controlPath ? { controlPath: f.controlPath } : {}),
      message: f.description,
      ...(f.descriptionShort ? { hint: f.descriptionShort } : {}),
    }));
  } else if (e instanceof BusinessError) {
    d.severity = e.severity;
    d.source = e.source;
  } else if (e instanceof CardPartStubError) {
    const ctx = e.context ?? {};
    if (typeof ctx.pageId === 'string') d.pageId = ctx.pageId;
    if (typeof ctx.hostHint === 'string') d.hostHint = ctx.hostHint;
  } else if (e instanceof StaleContextError) {
    d.expectedGeneration = e.expectedGeneration;
    d.actualGeneration = e.actualGeneration;
  } else if (e instanceof InvalidBookmarkError) {
    d.bookmark = e.bookmark;
    d.sent = e.sent;
  } else if (e instanceof MultiRowActionUnavailableError) {
    d.actionName = e.actionName;
    d.selectionCount = e.selectionCount;
  } else if (e instanceof SignInRequiredError) {
    d.openedWindow = e.openedWindow;
    d.reason = e.reason;
  } else if (e instanceof DeviceLoginRequiredError) {
    d.verificationUri = e.verificationUri;
    d.userCode = e.userCode;
    d.expiresAt = e.expiresAt;
  } else if (e instanceof BCMcpUnavailableError) {
    d.reason = e.reason;
  } else if (e instanceof ApiActionError && e.odataCode) {
    d.odataCode = e.odataCode;
  } else if (e instanceof ActionNotFoundError) {
    if (e.availableActions) d.availableActions = e.availableActions;
    if (e.availableCues) d.availableCues = e.availableCues;
    if (e.foundInSection) d.foundInSection = e.foundInSection;
  } else if (e instanceof ActionDisabledError) {
    d.action = e.action;
  } else if (e instanceof DialogNotOnTopError) {
    d.dialogFormId = e.dialogFormId;
    d.topDialogFormId = e.topDialogFormId;
  } else if (e instanceof DialogNotOpenError) {
    d.dialogFormId = e.dialogFormId;
  } else if (e instanceof SectionNotFoundError) {
    d.availableSections = e.availableSections;
  } else if (e instanceof TabNotFoundError) {
    d.availableTabs = e.availableTabs;
  } else if (e instanceof RecordNotFoundError) {
    d.pageId = e.pageId;
    d.bookmark = e.bookmark;
    if (e.bcText) d.bcText = e.bcText;
  } else if (e instanceof PageNotFoundError) {
    d.pageId = e.pageId;
  } else if (e instanceof FieldNotFoundError) {
    if (e.availableFields) d.availableFields = e.availableFields;
    if (e.availableColumns) d.availableColumns = e.availableColumns;
  } else if (e instanceof AmbiguousFieldError) {
    d.candidates = e.candidates;
  } else if (e instanceof AddInNotFoundError) {
    d.availableAddIns = e.availableAddIns;
  } else if (e instanceof ConnectionError && e.status != null) {
    d.status = e.status;
  }
  return d;
}

/**
 * The ONE formatter. `like` is any {code?, message} — a BCError instance (so the
 * `detailsFor` instanceof branches fire and carry rich fields), a gate failure,
 * or a bare throw. Produces a strict, machine-readable ErrorBody.
 */
export function toBcErrorBody(
  tool: string,
  like: { code?: string; message: string },
  extraDetails?: ErrorDetails,
): ErrorBody {
  const rule = (like.code && RULES[like.code]) || FALLBACK;
  // A bookmark refused locally (nothing sent): the session is intact, and the same call is
  // refused again, so it is not retryable and the hint must not say BC ended the session.
  const localBookmark = like instanceof InvalidBookmarkError && !like.sent;
  // A session in another company than before: a client that retries on the flag would run there.
  const otherCompany = like instanceof SessionLostError && like.previousCompany !== undefined;
  const nextSteps = [
    like instanceof SessionLostError && like.reconnectFailed
      ? 'The session was lost and reconnecting to BC failed. Check that BC is reachable, then retry; re-open any pages with bc_open_page.'
      : otherCompany
        ? OTHER_COMPANY_HINT
        : localBookmark
          ? like.hint ?? LOCAL_BOOKMARK_HINT
          : (like.code && errorHint(like.code)) || DEFAULT_NEXT[rule.code] || 'Retry the operation.',
  ];
  const details = { ...detailsFor(like), ...extraDetails };
  return errorBody(
    tool,
    new ToolboxError(rule.code, String(like.message ?? 'Unknown error'), rule.category, !localBookmark && !otherCompany && rule.retryable, details),
    nextSteps,
  );
}

/**
 * The MCP isError tool result. The body rides ONLY in content text: structuredContent must
 * conform to the tool's outputSchema (MCP spec), which an error body never does, and the SDK
 * client validates it even on isError results, so a client would throw instead of showing the error.
 */
export function bcErrorResult(
  id: unknown,
  tool: string,
  like: { code?: string; message: string },
  extra?: ErrorDetails,
) {
  const body = toBcErrorBody(tool, like, extra);
  return {
    jsonrpc: '2.0' as const,
    id,
    result: {
      content: [{ type: 'text' as const, text: JSON.stringify(body) }],
      isError: true,
    },
  };
}
