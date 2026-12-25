import type { DeploymentReady, FixedEndPointAuth } from './ests-types.js';

/** BC Online clusters always live under dynamics.com (e.g. *.appservices.*.businesscentral.dynamics.com). */
function isBcClusterHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'dynamics.com' || h.endsWith('.dynamics.com');
}

export function parseBalancedObject(src: string, from: number): Record<string, unknown> | undefined {
  const start = src.indexOf('{', from);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = start; j < src.length; j++) {
    const ch = src[j];
    if (inString) {
      // Braces inside JSON string values (error texts, URLs, localized
      // strings) must not affect the depth count.
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(src.slice(start, j + 1)) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export function parseConfig(html: string): Record<string, unknown> | undefined {
  const i = html.indexOf('$Config=');
  if (i < 0) return undefined;
  return parseBalancedObject(html, i);
}

export function parseFixedEndPoint(html: string): Record<string, unknown> | undefined {
  const i = html.indexOf('FixedEndPoint.start(');
  if (i < 0) return undefined;
  return parseBalancedObject(html, i);
}

const NAMED_ENTITIES: Record<string, string> = { quot: '"', lt: '<', gt: '>', amp: '&' };

export function decodeHtml(s: string): string {
  // One pass, so "&amp;lt;" becomes "&lt;" and is not decoded again to "<".
  // .NET's HtmlEncoder writes numeric entities ("+" as "&#x2B;"). The digit limits keep the
  // number inside the range String.fromCodePoint accepts.
  return s.replace(/&(?:#x([0-9a-f]{1,5})|#(\d{1,6})|(quot|lt|gt|amp));/gi,
    (_, hex?: string, dec?: string, name?: string) => name
      ? NAMED_ENTITIES[name.toLowerCase()]!
      : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)));
}

export function extractInputs(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const tags = html.match(/<input\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const name = tag.match(/\bname\s*=\s*["']([^"']*)["']/i)?.[1];
    const value = tag.match(/\bvalue\s*=\s*["']([^"']*)["']/i)?.[1] ?? '';
    if (name) fields[decodeHtml(name)] = decodeHtml(value);
  }
  return fields;
}

export function extractForm(html: string): { action: string; fields: Record<string, string> } | undefined {
  const actionRaw = html.match(/<form\b[^>]*\baction\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!actionRaw) return undefined;
  return { action: decodeHtml(actionRaw), fields: extractInputs(html) };
}

export function isRemoteSignIn(form: { action: string; fields: Record<string, string> }): boolean {
  return form.action.includes('remote-sign-in') || 'code' in form.fields;
}

export function extractFceToken(html: string): string {
  return html.match(/id=["']RequestVerificationToken["'][^>]*value=["']([^"']+)/i)?.[1]
    ?? html.match(/value=["']([^"']+)["'][^>]*id=["']RequestVerificationToken["']/i)?.[1]
    ?? '';
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

export function pageInfo(html: string): { pgid: string; hpgid: string; err: string; proofs: string[] } {
  const cfg = parseConfig(html);
  if (!cfg) return { pgid: '', hpgid: '', err: '', proofs: [] };
  const proofs: string[] = [];
  const arr = cfg['arrUserProofs'];
  if (Array.isArray(arr)) {
    for (const p of arr) {
      if (p && typeof p === 'object' && 'authMethodId' in p) {
        proofs.push(String((p as { authMethodId: unknown }).authMethodId));
      }
    }
  }
  return {
    pgid: asString(cfg['pgid']),
    hpgid: asString(cfg['hpgid']),
    err: asString(cfg['sErrTxt']),
    proofs,
  };
}

export function extractFixedEndPointAuth(fp: Record<string, unknown>): FixedEndPointAuth {
  const auth = (fp['authentication'] && typeof fp['authentication'] === 'object')
    ? fp['authentication'] as Record<string, unknown>
    : {};
  return {
    accessToken: asString(auth['accessToken']),
    authorizationCode: asString(auth['authorizationCode']),
    homeAccountId: asString(auth['homeAccountId']),
    sharedAuthCookieName: asString(auth['sharedAuthCookieName']),
  };
}

/** The `status` word of a deployment answer (`Ready`, `DoesNotExist`, ...), or undefined. */
export function deploymentStatus(text: string): string | undefined {
  try {
    const status = (JSON.parse(text) as { status?: unknown } | null)?.status;
    return typeof status === 'string' && /^\w{1,40}$/.test(status) ? status : undefined;
  } catch {
    return undefined;
  }
}

export function parseDeploymentJson(text: string): DeploymentReady | undefined {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const status = asString(json['status']);
  if (status.toLowerCase() !== 'ready') return undefined;

  let clusterAddress = '';
  const data = json['data'];
  if (typeof data === 'string') clusterAddress = data;
  else if (data && typeof data === 'object' && 'clusterAddress' in data) {
    clusterAddress = asString((data as { clusterAddress: unknown }).clusterAddress);
  }
  if (!clusterAddress && typeof json['clusterAddress'] === 'string') {
    clusterAddress = json['clusterAddress'];
  }
  if (!clusterAddress) return undefined;

  let runtimeId = asString(json['runtimeId']);
  let tid = '';
  try {
    const url = new URL(clusterAddress);
    // The cluster address drives the /csh WebSocket and the AUTHENTICATETOKEN
    // POST that carries the access token. Only accept an https host under
    // dynamics.com so a tampered deployment response cannot redirect either to
    // an attacker-controlled origin.
    if (url.protocol !== 'https:' || !isBcClusterHost(url.hostname)) return undefined;
    if (!runtimeId) runtimeId = url.searchParams.get('tenant') ?? '';
    tid = url.searchParams.get('tid') ?? '';
  } catch {
    return undefined;
  }
  if (!runtimeId) return undefined;
  return { status, clusterAddress, runtimeId, tid };
}
