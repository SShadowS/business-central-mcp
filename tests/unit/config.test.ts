import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig } from '../../src/core/config.js';
import { BC_API_DELEGATED_SCOPE } from '../../src/connection/auth/oauth-defaults.js';

describe('loadConfig', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.BC_BASE_URL = 'http://test/BC';
    process.env.BC_USERNAME = 'testuser';
    process.env.BC_PASSWORD = 'testpass';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('loads required values from env', () => {
    const config = loadConfig();
    expect(config.bc.baseUrl).toBe('http://test/BC');
    expect(config.bc.username).toBe('testuser');
    expect(config.bc.password).toBe('testpass');
  });

  it('throws on missing BC_BASE_URL', () => {
    delete process.env.BC_BASE_URL;
    expect(() => loadConfig()).toThrow('BC_BASE_URL');
  });

  it('throws on missing BC_USERNAME', () => {
    delete process.env.BC_USERNAME;
    expect(() => loadConfig()).toThrow('BC_USERNAME');
  });

  it('throws on missing BC_PASSWORD', () => {
    delete process.env.BC_PASSWORD;
    expect(() => loadConfig()).toThrow('BC_PASSWORD');
  });

  it('uses defaults for optional values', () => {
    const config = loadConfig();
    expect(config.bc.tenantId).toBe('default');
    expect(config.bc.clientVersionString).toBe('28.0.0.0');
    expect(config.port).toBe(3000);
    expect(config.logging.level).toBe('info');
  });

  it('strips trailing slashes from BC_BASE_URL', () => {
    process.env.BC_BASE_URL = 'https://demoportaldev.continiaonline.com/eae32d34-6603-4490-b967-0e064de52c3f/';
    expect(loadConfig().bc.baseUrl).toBe('https://demoportaldev.continiaonline.com/eae32d34-6603-4490-b967-0e064de52c3f');
  });

  it('strips multiple trailing slashes from BC_BASE_URL', () => {
    process.env.BC_BASE_URL = 'http://test/BC///';
    expect(loadConfig().bc.baseUrl).toBe('http://test/BC');
  });

  it('overrides optional values from env', () => {
    process.env.BC_TENANT_ID = 'custom';
    process.env.PORT = '4000';
    process.env.LOG_LEVEL = 'debug';
    const config = loadConfig();
    expect(config.bc.tenantId).toBe('custom');
    expect(config.port).toBe(4000);
    expect(config.logging.level).toBe('debug');
  });

  it('rejects an in-doubt TTL short enough to prune an in-flight sent entry (#29)', () => {
    process.env.BC_OPERATION_INDOUBT_TTL = '60000';
    expect(() => loadConfig()).toThrow('BC_OPERATION_INDOUBT_TTL');
    process.env.BC_OPERATION_INDOUBT_TTL = '-1';
    expect(() => loadConfig()).toThrow('BC_OPERATION_INDOUBT_TTL');
    // Floor scales with BC_INVOKE_MAX_DURATION above 12h.
    process.env.BC_OPERATION_INDOUBT_TTL = '86400000';
    expect(loadConfig().operationRetention.inDoubtTtlMs).toBe(86_400_000);
    process.env.BC_INVOKE_MAX_DURATION = '50000000';
    expect(() => loadConfig()).toThrow('BC_OPERATION_INDOUBT_TTL');
  });

  it('rejects a non-positive BC_OPERATION_TTL', () => {
    process.env.BC_OPERATION_TTL = '0';
    expect(() => loadConfig()).toThrow('BC_OPERATION_TTL');
  });

  it('defaults authMode to NavUserPassword for on-prem URLs', () => {
    expect(loadConfig().bc.authMode).toBe('NavUserPassword');
    expect(loadConfig().bc.appendTenantQuery).toBe(true);
  });
});

describe('loadConfig OAuth / SaaS', () => {
  const TENANT = '7bcb54ae-6d5e-43c7-9402-928aed68ad00';
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.BC_USERNAME;
    delete process.env.BC_PASSWORD;
    delete process.env.BC_AAD_TENANT_ID;
    delete process.env.BC_CLIENT_ID;
    delete process.env.BC_AUTH;
    delete process.env.BC_ODATA_URL;
    delete process.env.BC_ENVIRONMENT;
    delete process.env.BC_TENANT_ID;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('auto-selects SaasWeb for a businesscentral.dynamics.com URL and parses tenant/env', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    const c = loadConfig();
    expect(c.bc.authMode).toBe('SaasWeb');
    expect(c.bc.tenantId).toBe(TENANT);
    expect(c.bc.environmentName).toBe('DEV');
    expect(c.bc.baseUrl).toBe(`https://businesscentral.dynamics.com/${TENANT}/DEV`);
    expect(c.bc.odataUrl).toBe(`https://api.businesscentral.dynamics.com/v2.0/${TENANT}/DEV`);
    expect(c.bc.appendTenantQuery).toBe(false);
    expect(c.bc.oauth).toBeUndefined();
    expect(c.bc.username).toBe('');
    expect(c.bc.password).toBe('');
  });

  it('populates oauth on SaaS when BC_CLIENT_ID is set', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    process.env.BC_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
    expect(loadConfig().bc.oauth).toEqual({
      aadTenantId: TENANT,
      clientId: '11111111-1111-1111-1111-111111111111',
      scope: BC_API_DELEGATED_SCOPE,
    });
  });

  it('does not require BC_USERNAME/BC_PASSWORD for SaaS', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    expect(() => loadConfig()).not.toThrow();
  });

  it('ignores BC_PASSWORD on a SaaS URL', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    process.env.BC_PASSWORD = 'leak';
    expect(loadConfig().bc.password).toBe('');
  });

  it('BC_AUTH=microsoft on a SaaS URL selects SaasToken with the BC_CLIENT_ID app', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    process.env.BC_AUTH = 'microsoft';
    process.env.BC_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
    const c = loadConfig();
    expect(c.bc.authMode).toBe('SaasToken');
    expect(c.bc.oauth?.clientId).toBe('11111111-1111-1111-1111-111111111111');
    expect(c.bc.password).toBe('');
  });

  it('BC_AUTH=microsoft requires BC_CLIENT_ID and a BC Online URL', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    process.env.BC_AUTH = 'microsoft';
    expect(() => loadConfig()).toThrow('BC_CLIENT_ID');
    process.env.BC_BASE_URL = 'http://cronus28/BC';
    process.env.BC_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
    expect(() => loadConfig()).toThrow('BC Online URL');
  });

  it('BC_AUTH=OAuth on an on-prem URL requires BC_AAD_TENANT_ID', () => {
    process.env.BC_BASE_URL = 'http://cronus28/BC';
    process.env.BC_AUTH = 'OAuth';
    expect(() => loadConfig()).toThrow('BC_AAD_TENANT_ID');
  });

  it('BC_AUTH=OAuth requires BC_CLIENT_ID', () => {
    process.env.BC_BASE_URL = 'http://cronus28/BC';
    process.env.BC_AUTH = 'OAuth';
    process.env.BC_AAD_TENANT_ID = TENANT;
    expect(() => loadConfig()).toThrow('BC_CLIENT_ID');
  });

  it('BC_AUTH=OAuth uses BC_CLIENT_ID once tenant and client are set', () => {
    process.env.BC_BASE_URL = 'http://cronus28/BC';
    process.env.BC_AUTH = 'OAuth';
    process.env.BC_AAD_TENANT_ID = TENANT;
    process.env.BC_CLIENT_ID = '11111111-1111-1111-1111-111111111111';
    const c = loadConfig();
    expect(c.bc.authMode).toBe('OAuth');
    expect(c.bc.oauth?.clientId).toBe('11111111-1111-1111-1111-111111111111');
  });

  it('BC_AUTH=NavUserPassword keeps requiring username/password even for a SaaS URL', () => {
    process.env.BC_BASE_URL = `https://businesscentral.dynamics.com/${TENANT}/DEV`;
    process.env.BC_AUTH = 'NavUserPassword';
    expect(() => loadConfig()).toThrow('BC_USERNAME');
  });
});

describe('download limits', () => {
  const KEYS = ['BC_MAX_DOWNLOAD_BYTES', 'BC_MAX_DOWNLOAD_TOTAL_BYTES', 'BC_MAX_DOWNLOADS', 'BC_DOWNLOAD_DIR', 'BC_REPORT_DIR', 'BC_BASE_URL', 'BC_USERNAME', 'BC_PASSWORD'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])); KEYS.forEach(k => delete process.env[k]); });
  afterEach(() => { KEYS.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); });

  it('defaults to 5MB / 10MB / 5 / no dir', () => {
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
    const c = loadConfig();
    expect(c.bc.downloadLimits).toEqual({ maxBytes: 5242880, maxTotalBytes: 10485760, maxDownloads: 5, dir: undefined });
  });

  it('BC_DOWNLOAD_DIR wins over BC_REPORT_DIR', () => {
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
    process.env.BC_REPORT_DIR = '/reports';
    process.env.BC_DOWNLOAD_DIR = '/downloads';
    expect(loadConfig().bc.downloadLimits.dir).toBe('/downloads');
  });

  it('falls back to BC_REPORT_DIR when BC_DOWNLOAD_DIR unset', () => {
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
    process.env.BC_REPORT_DIR = '/reports';
    expect(loadConfig().bc.downloadLimits.dir).toBe('/reports');
  });
});

describe('max selection', () => {
  const KEYS = ['BC_MAX_SELECTION', 'BC_BASE_URL', 'BC_USERNAME', 'BC_PASSWORD'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])); KEYS.forEach(k => delete process.env[k]); });
  afterEach(() => { KEYS.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); });

  it('defaults BC_MAX_SELECTION to 100', () => {
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
    expect(loadConfig().bc.maxSelection).toBe(100);
  });
  it('reads BC_MAX_SELECTION from env', () => {
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
    process.env.BC_MAX_SELECTION = '25';
    expect(loadConfig().bc.maxSelection).toBe(25);
  });
});

describe('invoke liveness (IsExecuting watchdog)', () => {
  const KEYS = ['BC_ISEXECUTING_POLL_INTERVAL', 'BC_INVOKE_MAX_DURATION', 'BC_BASE_URL', 'BC_USERNAME', 'BC_PASSWORD'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    KEYS.forEach(k => delete process.env[k]);
    process.env.BC_BASE_URL = 'http://x/BC';
    process.env.BC_USERNAME = 'test';
    process.env.BC_PASSWORD = 'test';
  });
  afterEach(() => { KEYS.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); });

  it('defaults to a 10s poll interval and a 600s ceiling', () => {
    const { bc } = loadConfig();
    expect(bc.isExecutingPollIntervalMs).toBe(10_000);
    expect(bc.invokeMaxDurationMs).toBe(600_000);
  });

  it('reads both from env (milliseconds, like BC_INVOKE_TIMEOUT)', () => {
    process.env.BC_ISEXECUTING_POLL_INTERVAL = '5000';
    process.env.BC_INVOKE_MAX_DURATION = '900000';
    const { bc } = loadConfig();
    expect(bc.isExecutingPollIntervalMs).toBe(5000);
    expect(bc.invokeMaxDurationMs).toBe(900_000);
  });

  it('rejects a poll interval at or above the ceiling', () => {
    process.env.BC_ISEXECUTING_POLL_INTERVAL = '60000';
    process.env.BC_INVOKE_MAX_DURATION = '60000';
    expect(() => loadConfig()).toThrow(/BC_ISEXECUTING_POLL_INTERVAL/);
  });

  it('rejects a non-positive poll interval', () => {
    process.env.BC_ISEXECUTING_POLL_INTERVAL = '0';
    expect(() => loadConfig()).toThrow(/BC_ISEXECUTING_POLL_INTERVAL/);
  });
});

describe('unresolved MCP client placeholders', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv, BC_BASE_URL: 'http://test/BC', BC_USERNAME: 'u', BC_PASSWORD: 'p' };
  });
  afterEach(() => { process.env = originalEnv; });
  const message = (): string => { try { loadConfig(); } catch (e) { return (e as Error).message; } return ''; };

  it('fails loadConfig on a literal ${input:...}, naming the setting and the placeholder', () => {
    process.env.BC_BASE_URL = '${input:bc_base_url}';
    expect(() => loadConfig()).toThrow(/BC_BASE_URL \(\$\{input:bc_base_url\}\).*inputs/);
  });

  it('catches ${env:...}, ${config:...}, ${command:...} and ${workspaceFolder[:Name]}, listing every one', () => {
    process.env.BC_USERNAME = '${env:BC_USER}';
    process.env.BC_PROFILE = '${config:editor.fontSize}';
    process.env.BC_ODATA_COMPANY = '${command:extension.commandvariable.x}';
    process.env.STATE_DIR = '${workspaceFolder:My Repo}/.state';
    process.env.LOG_DIR = '${workspaceFolder}/logs';
    const m = message();
    for (const part of ['BC_USERNAME (${env:BC_USER})', 'BC_PROFILE (${config:editor.fontSize})',
      'BC_ODATA_COMPANY (${command:extension.commandvariable.x})', 'STATE_DIR (${workspaceFolder:My Repo})', 'LOG_DIR (${workspaceFolder})']) {
      expect(m).toContain(part);
    }
  });

  it('names a secret setting without quoting the placeholder or any of its value', () => {
    process.env.BC_PASSWORD = 'secret-${input:pw}-secret';
    process.env.API_TOKEN = '${input:api_token}';
    const m = message();
    expect(m).toMatch(/BC_PASSWORD.*API_TOKEN|API_TOKEN.*BC_PASSWORD/);
    expect(m).not.toContain('${input:pw}');
    expect(m).not.toContain('${input:api_token}');
    expect(m).not.toContain('secret');
  });

  it('leaves passwords that merely contain ${ alone (ids are identifier characters only)', () => {
    for (const pw of ['pa${ss}word', 'Xy${env:Winter2026!}z', 'a${input:two words}b']) {
      process.env.BC_PASSWORD = pw;
      expect(() => loadConfig(), pw).not.toThrow();
    }
  });

  it('does not match the DXT ${user_config.*} or the central config file\'s bare ${VAR}', () => {
    process.env.BC_CLIENT_ID = '${user_config.bc_client_id}';
    process.env.BC_PROFILE = '${BC_PW}';
    expect(() => loadConfig()).not.toThrow();
  });

  it('ignores variables the server does not read', () => {
    process.env.SOME_OTHER_TOOL = '${input:not_ours}';
    expect(() => loadConfig()).not.toThrow();
  });
});
