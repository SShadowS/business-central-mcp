import type { BCInteraction } from './types.js';

export interface SessionContext {
  sessionId: string;
  sessionKey: string;
  company: string;
  tenantId: string;
  spaInstanceId: string;
}

export interface EncodeContext {
  callbackId: string;
  sequenceNo: string;
  lastClientAckSequenceNumber: number;
  openFormIds: ReadonlySet<string>;
  session: SessionContext;
}

export interface EncodedRpcCall {
  method: string;
  params: unknown[];
}

const BC_FEATURES = [
  'QueueInteractions', 'MetadataCache', 'CacheSession', 'DynamicsQuickEntry',
  'Multitasking', 'MultilineEdit', 'SaveValueToDatabasePromptly', 'CalcOnlyVisibleFlowFields',
];

const BC_SUPPORTED_EXTENSIONS = JSON.stringify([
  { Name: 'Microsoft.Dynamics.Nav.Client.PageNotifier' },
  { Name: 'Microsoft.Dynamics.Nav.Client.Capabilities.Tour' },
  { Name: 'Microsoft.Dynamics.Nav.Client.Capabilities.UserTours' },
  { Name: 'Microsoft.Dynamics.Nav.Client.Capabilities.AppSource' },
  { Name: 'Microsoft.Dynamics.Nav.Client.Capabilities.Designer' },
]);

export class InteractionEncoder {
  /**
   * @param clientVersion  BC client version string (e.g. "28.0.0.0").
   * @param applicationId  navigationContext.applicationId sent in OpenSession/Invoke.
   *   Must match what the NST expects for the target BC build. The web client on
   *   the SaaS/cronus images sends "FIN" (the default). On some on-prem BC 27
   *   (ltsc2025) containers the server expects "NAV" and throws
   *   NavCancelCredentialPromptException on OpenSession with "FIN" even though the
   *   WS handshake succeeds. Set via BC_APPLICATION_ID, or detected from the
   *   server by `SessionFactory` (`setApplicationId`) when that is unset.
   */
  constructor(
    readonly clientVersion: string,
    private applicationId: string = 'FIN',
  ) {}

  setApplicationId(applicationId: string): void {
    this.applicationId = applicationId;
  }

  encode(interaction: BCInteraction, context: EncodeContext): EncodedRpcCall {
    const invocation = this.buildInvocation(interaction, context.callbackId);
    return {
      method: 'Invoke',
      params: [{
        sessionId: context.session.sessionId,
        sessionKey: context.session.sessionKey,
        company: context.session.company,
        tenantId: context.session.tenantId,
        openFormIds: Array.from(context.openFormIds),
        interactionsToInvoke: [invocation],
        sequenceNo: context.sequenceNo,
        lastClientAckSequenceNumber: context.lastClientAckSequenceNumber,
        navigationContext: {
          applicationId: this.applicationId,
          deviceCategory: 0,
          spaInstanceId: context.session.spaInstanceId,
        },
        features: BC_FEATURES,
        supportedExtensions: BC_SUPPORTED_EXTENSIONS,
        telemetryClientActivityId: null,
        telemetryClientSessionId: null,
      }],
    };
  }

  /**
   * OpenSession login parameters (verified against decompiled BC):
   * - tenantId: tenant to connect to
   * - profile: BC profile id (e.g. "BUSINESS MANAGER"). Server uppercases and trims.
   *   Unknown ids silently fall back to the user's default profile, with a
   *   `ConnectionWarning.MissingProfile` returned in UserSettings. Empty string
   *   = use server default.
   *
   * Reference: `Microsoft.Dynamics.Framework.UI.Web/CallbackRequestData.cs`
   * Profile field; `Microsoft.Dynamics.Nav.Service/NSService.cs:OpenConnection`
   * resolution logic.
   */
  encodeOpenSession(tenantId: string, spaInstanceId: string, profile?: string, company?: string): EncodedRpcCall {
    return {
      method: 'OpenSession',
      params: [{
        openFormIds: [],
        sessionId: '',
        sequenceNo: null,
        lastClientAckSequenceNumber: -1,
        telemetryClientActivityId: null,
        telemetryTraceStartInfo: 'traceStartInfo=%5BWeb%20Client%20-%20Web%20browser%5D%20OpenForm',
        navigationContext: {
          applicationId: this.applicationId,
          deviceCategory: 0,
          spaInstanceId,
        },
        supportedExtensions: BC_SUPPORTED_EXTENSIONS,
        interactionsToInvoke: [{
          interactionName: 'OpenForm',
          skipExtendingSessionLifetime: false,
          namedParameters: JSON.stringify({
            query: `tenant=${tenantId}&runinframe=1`,
          }),
          callbackId: '0',
        }],
        tenantId,
        // The OpenSession `company` param is the ONLY thing that binds the
        // session to a company (verified live on cronus28): the per-request
        // envelope `company` and ChangeCompany SystemAction=500 do NOT rebind
        // an open session. A non-null value selects that company; null = the
        // server's default company. Company names are case-SENSITIVE here
        // (a wrong-case name throws NavWebFailedOpenCompanyException).
        company: company ?? null,
        telemetryClientSessionId: null,
        features: BC_FEATURES,
        profile: profile ?? '',
        rememberCompany: false,
        timeZoneInformation: this.getTimezoneInfo(),
        profileDescription: { Id: null, Caption: null, Description: null },
        disableResponseSequencing: true,
      }],
    };
  }

  private getTimezoneInfo() {
    const now = new Date();
    const offset = -now.getTimezoneOffset();
    const year = now.getFullYear();
    // Derive DST from the host timezone instead of hardcoding EU rules:
    // compare the January and July offsets. Equal offsets mean the zone
    // observes no DST; otherwise the difference is the DST shift.
    const janOffset = new Date(year, 0, 1).getTimezoneOffset();
    const julOffset = new Date(year, 6, 1).getTimezoneOffset();
    if (janOffset === julOffset) {
      // Zone has no DST -- send a zero-offset, zero-length DST period.
      const jan1 = new Date(year, 0, 1);
      return {
        timeZoneBaseOffset: offset,
        dstOffset: 0,
        dstPeriodStart: jan1.toISOString(),
        dstPeriodEnd: jan1.toISOString(),
      };
    }
    const dstStart = this.lastSunday(year, 2); // March (0-indexed)
    const dstEnd = this.lastSunday(year, 9);   // October (0-indexed)
    return {
      timeZoneBaseOffset: offset,
      dstOffset: Math.abs(janOffset - julOffset),
      dstPeriodStart: dstStart.toISOString(),
      dstPeriodEnd: dstEnd.toISOString(),
    };
  }

  private lastSunday(year: number, month: number): Date {
    const d = new Date(year, month + 1, 0); // Last day of month
    d.setDate(d.getDate() - d.getDay());    // Back to Sunday
    d.setHours(2, 0, 0, 0);
    return d;
  }

  private buildInvocation(interaction: BCInteraction, callbackId: string): Record<string, unknown> {
    switch (interaction.type) {
      case 'OpenForm':
        return { interactionName: 'OpenForm', namedParameters: JSON.stringify({ query: interaction.query }), controlPath: interaction.controlPath ?? 'server:c[0]', callbackId };
      case 'LoadForm':
        return { interactionName: 'LoadForm', formId: interaction.formId, namedParameters: JSON.stringify({ loadData: interaction.loadData, delayed: interaction.delayed ?? false, ...(interaction.openForm ? { openForm: true } : {}) }), callbackId };
      case 'CloseForm':
        return { interactionName: 'CloseForm', formId: interaction.formId, namedParameters: JSON.stringify({}), callbackId };
      case 'InvokeAction':
        return { interactionName: 'InvokeAction', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ systemAction: interaction.systemAction ?? 0, key: null, repeaterControlTarget: null, ...interaction.namedParameters }), callbackId };
      case 'SaveValue':
        // AlwaysCommitChange: SaveValueInteractionExecutionStrategy.Initialize reads it (optional,
        // default false); sent only when set, so every other SaveValue stays byte-identical.
        return { interactionName: 'SaveValue', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ newValue: interaction.newValue, ...(interaction.alwaysCommitChange ? { AlwaysCommitChange: true } : {}) }), callbackId };
      case 'Filter': {
        const filterParams: Record<string, unknown> = { filterOperation: interaction.filterOperation, filterColumnId: interaction.filterColumnId };
        if (interaction.filterValue !== undefined) filterParams['FilterValue'] = interaction.filterValue;
        if (interaction.userFilter !== undefined) filterParams['UserFilter'] = interaction.userFilter;
        return { interactionName: 'Filter', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify(filterParams), callbackId };
      }
      case 'SetCurrentRow':
        return { interactionName: 'SetCurrentRowAndRowsSelection', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ key: interaction.key, selectAll: false, rowsToSelect: interaction.rowsToSelect ?? [interaction.key], unselectAll: true, rowsToUnselect: [] }), callbackId };
      case 'ScrollRepeater':
        return { interactionName: 'ScrollRepeater', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ delta: interaction.delta }), callbackId };
      case 'SessionAction':
        return { interactionName: interaction.actionName, namedParameters: JSON.stringify(interaction.namedParameters ?? {}), controlPath: interaction.controlPath ?? 'server:c[0]', callbackId };
      case 'InvokeFileUploadAction':
        return { interactionName: 'InvokeFileUploadAction', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ files: interaction.files }), callbackId };
      case 'InvokeExtensibilityMethod':
        return { interactionName: 'InvokeExtensibilityMethod', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ MethodName: interaction.methodName, Arguments: interaction.args.map(a => JSON.stringify(a)), RefreshData: false }), callbackId };
      case 'IsExecuting':
        return { interactionName: 'IsExecuting', namedParameters: JSON.stringify({ SuppressInvalidSession: true }), callbackId };
      case 'SortColumn':
        // BC's InvokeActionExecutionStrategy reads SortOrder from a nested "Data"
        // sub-dictionary (GetOptionalNamedParameter<Dictionary>(namedParameters,
        // "Data") -> SortColumnAction.GetStateValue(state, "SortOrder", Ascending)).
        // A flat SortOrder is ignored and BC defaults to Ascending, so DESC must
        // nest the value under Data or it silently no-ops.
        // Reference: decompiled InvokeActionExecutionStrategy.cs (line 22),
        // SortColumnAction.cs. Verified live: nested Data reverses, flat does not.
        return { interactionName: 'InvokeAction', formId: interaction.formId, controlPath: interaction.controlPath, namedParameters: JSON.stringify({ systemAction: 470, key: null, repeaterControlTarget: null, Data: { SortOrder: interaction.sortOrder } }), callbackId };
    }
  }
}
