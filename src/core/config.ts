import { resolve } from 'node:path';
import { deriveODataUrl } from '../odata/odata-client.js';
import { parseSaasUrl } from '../connection/saas-url.js';
import { BC_API_DELEGATED_SCOPE } from '../connection/auth/oauth-defaults.js';
import type { LedgerRetention } from '../mcp/operation-ledger.js';

/**
 * `SaasToken` (BC_AUTH=microsoft, BC Online URL + BC_CLIENT_ID): the web client signed in with a token
 * from Microsoft's own sign-in page (SaasTokenSessionProvider). `SaasWeb`: the password window.
 */
export type AuthMode = 'NavUserPassword' | 'OAuth' | 'SaasWeb' | 'SaasToken';

export interface OAuthConfig {
  aadTenantId: string;
  clientId: string;
  scope: string;
}

export interface BCConfig {
  baseUrl: string;
  username: string;
  password: string;
  tenantId: string;
  /** SaaS environment name (DEV, sandbox, production). Undefined on-prem. */
  environmentName: string | undefined;
  authMode: AuthMode;
  oauth: OAuthConfig | undefined;
  /** When false, ODataClient does not append ?tenant= (SaaS has tenant in the path). */
  appendTenantQuery: boolean;
  profile: string;
  /** BC_APPLICATION_ID; undefined = detect from the server at session creation. */
  applicationId: string | undefined;
  clientVersionString: string;
  serverMajor: number;
  timeoutMs: number;
  invokeTimeoutMs: number;
  /** Silence tolerated on an in-flight invoke before probing BC's IsExecuting. */
  isExecutingPollIntervalMs: number;
  /** Absolute ceiling for one invoke, enforced even while IsExecuting is true. */
  invokeMaxDurationMs: number;
  reconnectMaxRetries: number;
  reconnectBaseDelayMs: number;
  /** Base URL for the BC OData / Standard API endpoint (port 7048).
   *  Derived from baseUrl by injecting port 7048 if BC_ODATA_URL is not set.
   *  SaaS portal URLs derive https://api.businesscentral.dynamics.com/v2.0/{tenant}/{env}. */
  odataUrl: string;
  /** Company name for OData queries. Omit to use the first available company. */
  odataCompanyName: string | undefined;
  /** BC's native MCP server (BC 29+), served by the OData host as `{odataUrl}/mcp`
   *  (decompiled `McpHostFactory`; verified live on BC 29.1). `BC_MCP_URL` overrides. */
  mcpUrl: string;
  downloadLimits: {
    maxBytes: number;
    maxTotalBytes: number;
    maxDownloads: number;
    /** Directory to write captured downloads to. undefined = no disk write. */
    dir: string | undefined;
  };
  /** Max bookmarks accepted in one multi-row selection (bc_execute_action bookmarks[]). */
  maxSelection: number;
}

export interface LoggingConfig {
  level: string;
  channels: string;
  dir: string;
  redactValues: boolean;
}

export interface ServerConfig {
  bindAddress: string;
  diagnosticsEnabled: boolean;
  apiToken?: string;
}

export interface AppConfig {
  bc: BCConfig;
  logging: LoggingConfig;
  server: ServerConfig;
  port: number;
  stateDir: string;
  /** operationId ledger retention (#29): BC_OPERATION_TTL / BC_OPERATION_INDOUBT_TTL, in ms. */
  operationRetention: LedgerRetention;
}

/**
 * Variable syntax an MCP client is meant to substitute before starting the server (VS Code
 * `mcp.json`: `${input:id}`, `${env:NAME}`, `${config:a.b}`, `${command:x.y}`, `${workspaceFolder}`,
 * `${workspaceFolder:Name}`, ...). Reaching us literally means the client did not resolve it, e.g.
 * an `inputs` entry missing for the id. Ids are identifier characters only (`[\w.-]`), so a
 * password like `Xy${env:Winter2026!}z` is not flagged. Not matched on purpose: the DXT manifest's
 * `${user_config.*}` (optional fields stay blank on BC Online) and the central config file's own
 * `${VAR}`, which `connection-resolver.ts` expands itself.
 */
const UNRESOLVED_PLACEHOLDER = /\$\{(?:(?:input|env|config|command):[\w.-]+|workspaceFolder(?::[\w .-]+)?|workspaceFolderBasename|userHome|cwd|pathSeparator)\}/;

/** The settings this server reads that are not BC_-prefixed. */
const OTHER_SETTINGS = ['API_TOKEN', 'BIND_ADDRESS', 'DIAGNOSTICS_ENABLED', 'LOG_CHANNELS', 'LOG_DIR', 'LOG_LEVEL', 'LOG_REDACT_VALUES', 'PORT', 'STATE_DIR'];

/** Settings whose value is a secret: the error names them but never quotes any part of the value. */
const isSecretSetting = (name: string): boolean => /PASSWORD|TOKEN|SECRET/.test(name);

/**
 * Fail before any network request when a setting still holds an unresolved client placeholder:
 * a literal `${input:bc_base_url}` otherwise reaches the connection code and surfaces as an
 * unreachable endpoint. The message names the setting and, for settings that are not secrets,
 * the placeholder; never the rest of the value. The error ends up in the client's log.
 */
export function assertNoUnresolvedPlaceholders(env: NodeJS.ProcessEnv = process.env): void {
  const unresolved: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !(name.startsWith('BC_') || OTHER_SETTINGS.includes(name))) continue;
    const m = UNRESOLVED_PLACEHOLDER.exec(value);
    if (m) unresolved.push(isSecretSetting(name) ? name : `${name} (${m[0]})`);
  }
  if (unresolved.length === 0) return;
  throw new Error(
    `Unresolved MCP client variable in ${unresolved.join(', ')}. The MCP client did not substitute it before starting the server: ` +
    'check that your client config defines it (in VS Code mcp.json, an "inputs" entry with that id, or the referenced environment variable), or set the value directly.',
  );
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Required environment variable ${name} is not set. See .env.example for configuration.`);
  }
  return value;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

function optionalEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) throw new Error(`${name} must be an integer, got: ${raw}`);
  return parsed;
}

function optionalEnvBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw === 'true' || raw === '1';
}

export function loadConfig(): AppConfig {
  assertNoUnresolvedPlaceholders();
  const bindAddress = optionalEnv('BIND_ADDRESS', '127.0.0.1');
  const apiToken = process.env.API_TOKEN;

  if (bindAddress !== '127.0.0.1' && bindAddress !== 'localhost' && !apiToken) {
    throw new Error('API_TOKEN is required when BIND_ADDRESS is non-loopback');
  }

  const isExecutingPollIntervalMs = optionalEnvInt('BC_ISEXECUTING_POLL_INTERVAL', 10_000);
  const invokeMaxDurationMs = optionalEnvInt('BC_INVOKE_MAX_DURATION', 600_000);
  if (isExecutingPollIntervalMs <= 0 || isExecutingPollIntervalMs >= invokeMaxDurationMs) {
    throw new Error(`BC_ISEXECUTING_POLL_INTERVAL (${isExecutingPollIntervalMs}) must be > 0 and below BC_INVOKE_MAX_DURATION (${invokeMaxDurationMs})`);
  }

  // prune() deletes `sent` entries older than the in-doubt TTL. A `sent` entry
  // can be a live call (one tool call may span several invokes, each up to
  // BC_INVOKE_MAX_DURATION); deleting it lets a same-id retry re-run the
  // mutation and makes the original call's settle() fail. Floor it well clear.
  const completedTtlMs = optionalEnvInt('BC_OPERATION_TTL', 86_400_000);
  const inDoubtTtlMs = optionalEnvInt('BC_OPERATION_INDOUBT_TTL', 2_592_000_000);
  const minInDoubtTtlMs = Math.max(86_400_000, 2 * invokeMaxDurationMs);
  if (completedTtlMs <= 0) throw new Error(`BC_OPERATION_TTL (${completedTtlMs}) must be > 0`);
  if (inDoubtTtlMs < minInDoubtTtlMs) {
    throw new Error(`BC_OPERATION_INDOUBT_TTL (${inDoubtTtlMs}) must be at least ${minInDoubtTtlMs} (24h, and 2x BC_INVOKE_MAX_DURATION): a younger sent entry may be an in-flight call`);
  }

  const rawBaseUrl = requireEnv('BC_BASE_URL').replace(/\/+$/, '');
  const saas = parseSaasUrl(rawBaseUrl);
  const resolved = resolveAuth(saas);
  const odataUrl = deriveODataUrl(saas ? saas.portalUrl : rawBaseUrl);

  return {
    bc: {
      baseUrl: saas ? saas.portalUrl : rawBaseUrl,
      username: resolved.username,
      password: resolved.password,
      tenantId: resolved.tenantId,
      environmentName: resolved.environmentName,
      authMode: resolved.authMode,
      oauth: resolved.oauth,
      appendTenantQuery: resolved.appendTenantQuery,
      profile: optionalEnv('BC_PROFILE', ''),
      applicationId: process.env.BC_APPLICATION_ID || undefined,
      clientVersionString: optionalEnv('BC_CLIENT_VERSION', '28.0.0.0'),
      serverMajor: optionalEnvInt('BC_SERVER_MAJOR', 28),
      timeoutMs: optionalEnvInt('BC_TIMEOUT', 120000),
      invokeTimeoutMs: optionalEnvInt('BC_INVOKE_TIMEOUT', 30000),
      isExecutingPollIntervalMs,
      invokeMaxDurationMs,
      reconnectMaxRetries: optionalEnvInt('BC_RECONNECT_MAX_RETRIES', 4),
      reconnectBaseDelayMs: optionalEnvInt('BC_RECONNECT_BASE_DELAY', 1000),
      odataUrl,
      odataCompanyName: process.env.BC_ODATA_COMPANY || undefined,
      mcpUrl: (process.env.BC_MCP_URL || `${odataUrl}/mcp`).replace(/\/+$/, ''),
      downloadLimits: {
        maxBytes: optionalEnvInt('BC_MAX_DOWNLOAD_BYTES', 5_242_880),
        maxTotalBytes: optionalEnvInt('BC_MAX_DOWNLOAD_TOTAL_BYTES', 10_485_760),
        maxDownloads: optionalEnvInt('BC_MAX_DOWNLOADS', 5),
        dir: process.env['BC_DOWNLOAD_DIR'] || process.env['BC_REPORT_DIR'] || undefined,
      },
      maxSelection: optionalEnvInt('BC_MAX_SELECTION', 100),
    },
    logging: {
      level: optionalEnv('LOG_LEVEL', 'info'),
      channels: optionalEnv('LOG_CHANNELS', ''),
      dir: optionalEnv('LOG_DIR', './logs'),
      redactValues: optionalEnvBool('LOG_REDACT_VALUES', false),
    },
    server: {
      bindAddress,
      diagnosticsEnabled: optionalEnvBool('DIAGNOSTICS_ENABLED', false),
      apiToken,
    },
    port: optionalEnvInt('PORT', 3000),
    // Auth cookies / OAuth tokens are per working directory (the AL repo
    // Grok was started in). Relative STATE_DIR is resolved against cwd so
    // two repos never share a login. Sessions in the same repo share the file.
    stateDir: resolve(optionalEnv('STATE_DIR', '.state')),
    operationRetention: {
      completedTtlMs,
      inDoubtTtlMs,
    },
  };
}

function deviceOAuthConfig(aadTenantId: string): OAuthConfig | undefined {
  const clientId = process.env.BC_CLIENT_ID || '';
  if (!clientId) return undefined;
  return {
    aadTenantId,
    clientId,
    scope: process.env.BC_OAUTH_SCOPE || BC_API_DELEGATED_SCOPE,
  };
}

function resolveAuthMode(raw: string | undefined, isSaas: boolean): AuthMode {
  const value = (raw ?? 'auto').trim().toLowerCase();
  if (value === 'oauth' || value === 'aad' || value === 'entra') return 'OAuth';
  if (value === 'navuserpassword' || value === 'userpassword' || value === 'password') {
    return 'NavUserPassword';
  }
  if (value === 'saasweb' || value === 'saas' || value === 'web') return 'SaasWeb';
  if (value === 'microsoft' || value === 'saastoken') return 'SaasToken';
  return isSaas ? 'SaasWeb' : 'NavUserPassword';
}

function resolveAuth(saas: ReturnType<typeof parseSaasUrl>): {
  authMode: AuthMode;
  username: string;
  password: string;
  tenantId: string;
  environmentName: string | undefined;
  oauth: OAuthConfig | undefined;
  appendTenantQuery: boolean;
} {
  const authMode = resolveAuthMode(process.env.BC_AUTH, saas !== undefined);
  const environmentName = process.env.BC_ENVIRONMENT || saas?.environmentName;
  const tenantId = process.env.BC_TENANT_ID || saas?.aadTenantId || 'default';

  if (authMode === 'SaasToken') {
    if (!saas) {
      throw new Error('BC_AUTH=microsoft needs a BC Online URL (https://businesscentral.dynamics.com/<tenant>/<environment>) in BC_BASE_URL.');
    }
    const oauth = deviceOAuthConfig(saas.aadTenantId);
    if (!oauth) {
      throw new Error(
        'BC_AUTH=microsoft requires BC_CLIENT_ID: a multi-tenant public Entra app with delegated '
        + 'Dynamics 365 Business Central user_impersonation and a http://localhost redirect URI (see docs/saas.md).',
      );
    }
    return {
      authMode,
      username: optionalEnv('BC_USERNAME', ''),
      password: '',
      tenantId,
      environmentName,
      oauth,
      appendTenantQuery: false,
    };
  }

  if (authMode === 'SaasWeb') {
    if (process.env.BC_PASSWORD) {
      process.stderr.write(
        '[config] BC_PASSWORD is ignored for BC Online. Sign in via the local window or `npx business-central-mcp login`.\n',
      );
    }
    return {
      authMode,
      username: optionalEnv('BC_USERNAME', ''),
      password: '',
      tenantId,
      environmentName,
      oauth: deviceOAuthConfig(saas?.aadTenantId || process.env.BC_AAD_TENANT_ID || tenantId),
      appendTenantQuery: false,
    };
  }

  if (authMode === 'NavUserPassword') {
    return {
      authMode,
      username: requireEnv('BC_USERNAME'),
      password: requireEnv('BC_PASSWORD'),
      tenantId,
      environmentName,
      oauth: undefined,
      appendTenantQuery: saas === undefined,
    };
  }

  const aadTenantId = process.env.BC_AAD_TENANT_ID || saas?.aadTenantId || '';
  if (!aadTenantId) {
    throw new Error(
      'OAuth requires the Entra tenant id. Use a SaaS URL '
      + '(https://businesscentral.dynamics.com/{tenant}/{environment}) or set BC_AAD_TENANT_ID.',
    );
  }
  const oauth = deviceOAuthConfig(aadTenantId);
  if (!oauth) {
    throw new Error(
      'BC_AUTH=OAuth requires BC_CLIENT_ID: a multi-tenant public Entra app with delegated '
      + 'Dynamics 365 Business Central user_impersonation and public client flows allowed. '
      + 'See README "bc_query on SaaS".',
    );
  }
  return {
    authMode,
    username: optionalEnv('BC_USERNAME', ''),
    password: optionalEnv('BC_PASSWORD', ''),
    tenantId,
    environmentName,
    oauth,
    appendTenantQuery: saas === undefined,
  };
}
