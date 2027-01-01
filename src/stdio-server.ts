#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { loadConfig } from './core/config.js';
import { loadDotenv } from './core/dotenv-loader.js';
import { resolveConnection } from './core/connection-resolver.js';
import { describeConnectionTarget, targetHint } from './core/connection-target.js';
import { ConnectionInfoOperation, connectionState } from './operations/connection-info.js';
import { createLogger } from './core/logger.js';
import { composeAuthProviders } from './connection/auth/create-auth-provider.js';
import { ClientElicitationPort } from './mcp/elicitation-port.js';
import { ConnectionFactory } from './connection/connection-factory.js';
import { EventDecoder } from './protocol/event-decoder.js';
import { InteractionEncoder } from './protocol/interaction-encoder.js';
import { applicationIdProbeFor } from './connection/application-id-probe.js';
import { PageContextRepository } from './protocol/page-context-repo.js';
import { SessionFactory } from './session/session-factory.js';
import { SessionManager } from './session/session-manager.js';
import type { BCSession } from './session/bc-session.js';
import { PageService } from './services/page-service.js';
import { DataService } from './services/data-service.js';
import { ActionService } from './services/action-service.js';
import { FilterService } from './services/filter-service.js';
import { SortService } from './services/sort-service.js';
import { NavigationService } from './services/navigation-service.js';
import { SearchService } from './services/search-service.js';
import { OpenPageOperation } from './operations/open-page.js';
import { ReadDataOperation } from './operations/read-data.js';
import { ReadForRowsOperation } from './operations/read-for-rows.js';
import { WriteDataOperation } from './operations/write-data.js';
import { ExecuteActionOperation } from './operations/execute-action.js';
import { ClosePageOperation } from './operations/close-page.js';
import { SearchPagesOperation } from './operations/search-pages.js';
import { NavigateOperation } from './operations/navigate.js';
import { RespondDialogOperation } from './operations/respond-dialog.js';
import { SwitchCompanyOperation } from './operations/switch-company.js';
import { ListCompaniesOperation } from './operations/list-companies.js';
import { RunReportOperation } from './operations/run-report.js';
import { ReportFilterService } from './services/report-filter-service.js';
import { RunTestsOperation } from './operations/run-tests.js';
import { WizardNavigateOperation } from './operations/wizard-navigate.js';
import { DownloadService } from './services/download-service.js';
import { AddInScriptScanner } from './services/addin-scripts.js';
import { UploadService } from './services/upload-service.js';
import { UploadFileOperation } from './operations/upload-file.js';
import { LookupService } from './services/lookup-service.js';
import { LookupOperation } from './operations/lookup.js';
import { LookupSelectOperation } from './operations/lookup-select.js';
import { createQueryOperation } from './operations/query.js';
import { DataQueryOperation } from './operations/data-query.js';
import { ApiActionsOperation } from './operations/api-actions.js';
import { createBCMcpRuntime } from './bcmcp/bc-mcp-tools.js';
import { buildToolRegistry, type Operations } from './mcp/tool-registry.js';
import { MCPHandler } from './mcp/handler.js';
import { OperationLedger } from './mcp/operation-ledger.js';
import { createGate, createLazyTools } from './mcp/lazy-tools.js';
import { GetOperationOperation } from './operations/get-operation.js';
import { PROMPTS } from './mcp/prompts.js';
import { SKILLS } from './mcp/skills.js';
// isErr no longer needed — SessionManager handles session creation errors internally

async function main() {
  loadDotenv();
  const connection = resolveConnection();

  if (process.argv[2] === 'login') {
    const { runLoginCli } = await import('./cli/login.js');
    await runLoginCli(loadConfig());
    process.exit(process.exitCode ?? 0);
  }

  const config = loadConfig();
  // Logger already writes to stderr (via writeStderr in logger.ts) — stdout is sacred (JSON-RPC only)
  const logger = createLogger(config.logging);

  if (connection.source !== 'none') {
    logger.info('Connection resolved from central config', {
      connection: connection.connectionName,
      source: connection.source,
      configPath: connection.configPath,
      injected: connection.injected,
    });
  }

  logger.info('BC MCP Server v2 (stdio) starting...');

  // Infrastructure
  const elicitationPort = new ClientElicitationPort();
  const { uiAuth, apiAuth } = composeAuthProviders(config, logger, elicitationPort);
  const connectionFactory = new ConnectionFactory(uiAuth, config.bc, logger);
  const queryOperation = createQueryOperation(config, apiAuth);
  // The getter runs per call, after sessionManager exists.
  const bcMcp = createBCMcpRuntime(config, apiAuth, logger, () => sessionManager.company);
  const dataQueryOperation = new DataQueryOperation(bcMcp.runner);
  const apiActionsOperation = new ApiActionsOperation(bcMcp.runner);

  // Protocol
  const decoder = new EventDecoder();
  const encoder = new InteractionEncoder(config.bc.clientVersionString, config.bc.applicationId);
  const pageContextRepo = new PageContextRepository();

  // Session — created lazily on first tools/call, with automatic recovery
  const sessionFactory = new SessionFactory(
    connectionFactory, decoder, encoder, logger, config.bc.tenantId, config.bc.invokeTimeoutMs, config.bc.profile,
    { pollIntervalMs: config.bc.isExecutingPollIntervalMs, maxDurationMs: config.bc.invokeMaxDurationMs },
    applicationIdProbeFor(config.bc),
  );
  const sessionManager = new SessionManager(sessionFactory, pageContextRepo, logger, {
    maxRetries: config.bc.reconnectMaxRetries,
    baseDelayMs: config.bc.reconnectBaseDelayMs,
  });
  // bc_connection_info and the target line in connection / sign-in errors: settings + live session only.
  const connectionTarget = describeConnectionTarget(config.bc, connection);
  const liveConnectionState = () => connectionState(() => sessionManager.currentSession, config.bc.odataCompanyName);
  const connectionInfoOperation = new ConnectionInfoOperation(connectionTarget, liveConnectionState);

  let realTools: ReturnType<typeof buildToolRegistry> | null = null;
  const ledger = new OperationLedger(config.stateDir, config.operationRetention);
  ledger.startPruning(logger);

  // Services — built once after session is available
  function buildServices(s: BCSession): ReturnType<typeof buildToolRegistry> {
    const pageService = new PageService(s, pageContextRepo, logger);
    const dataService = new DataService(s, pageContextRepo, logger);
    const actionService = new ActionService(s, pageContextRepo, logger);
    const filterService = new FilterService(s, pageContextRepo, logger);
    const sortService = new SortService(s, pageContextRepo, logger);
    const navigationService = new NavigationService(s, pageContextRepo, logger);
    const searchService = new SearchService(s, pageContextRepo, logger);
    const lookupService = new LookupService(s, pageContextRepo, logger);
    const httpClient = connectionFactory.createHttpClient();
    // Same-origin download guard must use the session's HTTP base (the tab
    // base on SaaS), not the portal baseUrl, or cluster DynamicFileHandler
    // URLs are misclassified as external and never fetched.
    const downloadService = new DownloadService(httpClient, connectionFactory.httpBaseUrl, config.bc.downloadLimits, logger);
    const uploadService = new UploadService(s, pageContextRepo, httpClient, logger);

    const readData = new ReadDataOperation(dataService, filterService, sortService, pageContextRepo, new AddInScriptScanner(httpClient, connectionFactory.httpBaseUrl, logger));
    const operations: Operations = {
      openPage: new OpenPageOperation(pageService, { readData, filters: filterService, logger }),
      readData,
      readForRows: new ReadForRowsOperation(readData, navigationService, s, pageContextRepo),
      writeData: new WriteDataOperation(dataService, pageContextRepo),
      executeAction: new ExecuteActionOperation(actionService, pageContextRepo, navigationService, downloadService, config.bc.maxSelection),
      closePage: new ClosePageOperation(pageService, pageContextRepo, filterService),
      searchPages: new SearchPagesOperation(searchService),
      navigate: new NavigateOperation(navigationService, pageContextRepo),
      respondDialog: new RespondDialogOperation(s, pageContextRepo, downloadService),
      switchCompany: new SwitchCompanyOperation(s, pageContextRepo, logger),
      listCompanies: new ListCompaniesOperation(pageService, dataService, () => s.companyName, logger),
      runReport: new RunReportOperation(s, pageContextRepo, downloadService, new ReportFilterService(s, pageContextRepo, logger)),
      wizardNavigate: new WizardNavigateOperation(actionService, pageContextRepo, downloadService),
      lookup: new LookupOperation(lookupService),
      lookupSelect: new LookupSelectOperation(lookupService, pageContextRepo),
      query: queryOperation,
      uploadFile: new UploadFileOperation(uploadService, pageContextRepo),
      getOperation: new GetOperationOperation(ledger, pageService, () => s.companyName, () => s.modalStackSnapshot().length > 0),
      runTests: new RunTestsOperation(pageService, dataService, actionService, pageContextRepo, logger),
      dataQuery: dataQueryOperation,
      apiActions: apiActionsOperation,
      connectionInfo: connectionInfoOperation,
    };

    return buildToolRegistry(operations);
  }

  // Build MCPHandler eagerly with lazy-executing tool wrappers.
  // Tool definitions (name, description, inputSchema, zodSchema) are static and
  // available immediately so initialize/tools/list work before any BC connection.
  // The execute functions call ensureSession() on first invocation.
  // SessionManager throws SessionLostError on recovery — MCPHandler catches it.

  async function ensureSession(): Promise<ReturnType<typeof buildToolRegistry>> {
    const s = await sessionManager.getSession();
    // Rebuild services if session was recreated
    if (realTools === null || sessionManager.needsServiceRebuild) {
      realTools = buildServices(s);
      sessionManager.markServicesRebuilt();
    }
    return realTools;
  }

  // Produce a static set of tool definitions whose execute functions delegate
  // lazily to the real operations (created on first tools/call).
  const staticTools = buildServices({} as BCSession);  // Only used to extract metadata
  const lazyTools = createLazyTools(staticTools, { ensureTools: ensureSession, sessionManager });

  const mcpHandler = new MCPHandler(lazyTools, logger, PROMPTS, {
    elicitationPort,
    gate: createGate(ledger, logger, pageContextRepo, sessionManager),
    skills: SKILLS,
    connectionHint: () => targetHint(connectionTarget, liveConnectionState().company),
  });

  // Read JSON-RPC from stdin, write responses to stdout
  const rl = createInterface({ input: process.stdin, terminal: false });

  rl.on('line', async (line: string) => {
    if (!line.trim()) return;

    let id: unknown = undefined;
    try {
      const request = JSON.parse(line) as { jsonrpc: string; id: unknown; method: string; params?: unknown };
      id = request.id;

      const response = await mcpHandler.handleRequest(request);

      // Notifications (no id) don't get responses
      if (request.id !== undefined && request.id !== null) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    } catch (e) {
      if (id !== undefined && id !== null) {
        const errorResponse = {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: e instanceof Error ? e.message : 'Internal error' },
        };
        process.stdout.write(JSON.stringify(errorResponse) + '\n');
      }
    }
  });

  rl.on('close', () => {
    logger.info('stdin closed, shutting down');
    void shutdown();
  });

  async function shutdown(): Promise<void> {
    logger.info('Shutting down...');
    sessionManager.close();
    await bcMcp.client.close();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  process.stderr.write(`[FATAL] ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
