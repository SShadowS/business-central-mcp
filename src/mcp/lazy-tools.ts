// The lazy tool wrapper and replay gate shared by the HTTP and stdio entry points.
// Kept in one unit-tested module so a wiring regression (a dead session surfacing as
// PROTOCOL_ERROR instead of SESSION_LOST, #74) cannot hide in either entry point.
import type { ToolDefinition } from './tool-registry.js';
import { IdempotencyGate } from './idempotency-gate.js';
import type { OperationLedger } from './operation-ledger.js';
import { createTargetDescriber } from '../operations/target-descriptor.js';
import { wireSendCount } from '../connection/bc-websocket.js';
import type { SessionManager } from '../session/session-manager.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { Logger } from '../core/logger.js';

/**
 * Tool definitions whose execute delegates to the real operations, built on first call.
 * Session-independent tools (e.g. bc_query over OData) must not require a /csh session
 * (SaaS OAuth can obtain an API token even when the web-client cookie session cannot be
 * established), so they run their own execute directly.
 */
export function createLazyTools(
  staticTools: ToolDefinition[],
  deps: { ensureTools: () => Promise<ToolDefinition[]>; sessionManager: SessionManager },
): ToolDefinition[] {
  return staticTools.map(toolDef => ({
    ...toolDef,
    execute: async (input: unknown) => {
      if (toolDef.sessionIndependent) {
        return toolDef.execute(input);
      }
      const tools = await deps.ensureTools();
      const resolved = tools.find(t => t.name === toolDef.name);
      if (!resolved) throw new Error(`Tool not found after session init: ${toolDef.name}`);
      if (!toolDef.companyNotRestored) deps.sessionManager.requireCompany();
      const result = await deps.sessionManager.recoverAfterFatal(await resolved.execute(input));
      if (toolDef.companyNotRestored === 'chooses' && (result as { ok?: boolean }).ok) deps.sessionManager.companyChosen();
      return result;
    },
  }));
}

export function createGate(
  ledger: OperationLedger,
  logger: Logger,
  repo: PageContextRepository,
  sessionManager: SessionManager,
): IdempotencyGate {
  return new IdempotencyGate(ledger, logger, createTargetDescriber(repo, () => sessionManager.company), wireSendCount);
}
