import type { AuthMode, BCConfig } from './config.js';
import type { ConnectionResolution } from './connection-resolver.js';

/**
 * Which Business Central this server talks to, from its resolved settings only. Built for
 * `bc_connection_info` and for the target line in connection and sign-in errors, so a client
 * with several BC servers configured can tell which one answered. Never carries a password,
 * token, cookie, or a URL query string or userinfo.
 */
export interface ConnectionTarget {
  kind: 'saas' | 'on-prem';
  /** On-prem: the web client base (`scheme://host[:port]/path`); BC Online: the portal host. */
  server: string;
  /** BC Online environment name (e.g. `sandbox`); absent on-prem. */
  environment?: string;
  /** On-prem tenant id; BC Online AAD tenant (GUID or domain). */
  tenant: string;
  authMode: AuthMode;
  /** The configured user, if any (BC Online: only prefills the sign-in window). */
  user?: string;
  /** The named connection from the central config file, when one was selected. */
  connection?: { name: string; source: string };
}

/** `scheme://host[:port]/path` without userinfo, query or fragment; the raw value if it is not a URL. */
function safeServer(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    return '(invalid BC_BASE_URL)';
  }
}

export function describeConnectionTarget(bc: BCConfig, resolution?: ConnectionResolution): ConnectionTarget {
  const saas = bc.authMode === 'SaasWeb' || bc.environmentName !== undefined;
  return {
    kind: saas ? 'saas' : 'on-prem',
    server: saas ? 'businesscentral.dynamics.com' : safeServer(bc.baseUrl),
    ...(saas && bc.environmentName ? { environment: bc.environmentName } : {}),
    tenant: bc.tenantId,
    authMode: bc.authMode,
    ...(bc.username ? { user: bc.username } : {}),
    ...(resolution?.connectionName ? { connection: { name: resolution.connectionName, source: resolution.source } } : {}),
  };
}

/** The UI session's company: the active one once a session is open, else not known yet. */
export interface CompanyState {
  /** Company of the open /csh session; null before the first session (or after it was lost). */
  active: string | null;
  /** `BC_ODATA_COMPANY` for bc_query / bc_data_* / bc_api_*; null when unset. */
  odataDefault: string | null;
}

/**
 * One line for errors and logs, e.g. `BC Online environment "sandbox" (tenant contoso.com), company: not yet known`
 * or `on-premises http://bc29/BC (tenant default), company: CRONUS (active), connection "local"`.
 */
export function targetHint(t: ConnectionTarget, company: CompanyState): string {
  const where = t.kind === 'saas'
    ? `BC Online environment "${t.environment ?? '?'}" (tenant ${t.tenant})`
    : `on-premises ${t.server} (tenant ${t.tenant})`;
  const co = company.active !== null ? `company: ${company.active} (active)` : 'company: not yet known';
  const odata = company.odataDefault !== null && company.odataDefault !== company.active
    ? `, API company: ${company.odataDefault}` : '';
  const conn = t.connection ? `, connection "${t.connection.name}"` : '';
  return `${where}, ${co}${odata}${conn}`;
}
