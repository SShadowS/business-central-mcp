// bc_connection_info and the target line in connection / sign-in errors: which BC this server
// is configured for, from settings and the live session only.
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { describeConnectionTarget, targetHint } from '../../src/core/connection-target.js';
import { ConnectionInfoOperation, connectionState } from '../../src/operations/connection-info.js';
import { ConnectionInfoOutputSchema } from '../../src/mcp/schemas.js';
import { MCPHandler } from '../../src/mcp/handler.js';
import type { ToolDefinition } from '../../src/mcp/tool-registry.js';
import { AuthenticationError, ConnectionError, SessionLostError, SignInRequiredError } from '../../src/core/errors.js';
import { makeTestBCConfig } from '../helpers/test-config.js';
import { errorBody } from '../helpers/error-body.js';

const saasConfig = () => makeTestBCConfig({
  baseUrl: 'https://businesscentral.dynamics.com/contoso.com/sandbox',
  authMode: 'SaasWeb', environmentName: 'sandbox', tenantId: 'contoso.com', username: '', password: '',
});

describe('describeConnectionTarget', () => {
  it('on-prem: the web client base without userinfo or query, tenant, auth mode, user', () => {
    const t = describeConnectionTarget(makeTestBCConfig({ baseUrl: 'http://admin:secret@bc29:8080/BC/?tenant=default&x=1', tenantId: 'default', username: 'admin' }));
    expect(t).toEqual({ kind: 'on-prem', server: 'http://bc29:8080/BC', tenant: 'default', authMode: 'NavUserPassword', user: 'admin' });
    expect(JSON.stringify(t)).not.toContain('secret');
  });

  it('BC Online: portal host and environment, no user when none is configured', () => {
    expect(describeConnectionTarget(saasConfig())).toEqual({
      kind: 'saas', server: 'businesscentral.dynamics.com', environment: 'sandbox', tenant: 'contoso.com', authMode: 'SaasWeb',
    });
  });

  it('never shows a scheme-less BC_BASE_URL (it would parse with the password in it)', () => {
    for (const baseUrl of ['admin:secret@bc29/BC', 'ftp://admin:secret@bc29/BC', 'not a url']) {
      const t = describeConnectionTarget(makeTestBCConfig({ baseUrl }));
      expect(t.server, baseUrl).toBe('(invalid BC_BASE_URL)');
      expect(JSON.stringify(t), baseUrl).not.toContain('secret');
      expect(targetHint(t, { active: null, odataDefault: null }), baseUrl).not.toContain('secret');
    }
  });

  it('stays on-prem when BC_ENVIRONMENT filled environmentName (BC Online is the SaaS auth mode or a portal URL)', () => {
    const t = describeConnectionTarget(makeTestBCConfig({ baseUrl: 'http://bc29/BC', environmentName: 'production' }));
    expect(t).toMatchObject({ kind: 'on-prem', server: 'http://bc29/BC' });
    expect(t.environment).toBeUndefined();
    const oauthSaas = describeConnectionTarget(makeTestBCConfig({
      baseUrl: 'https://businesscentral.dynamics.com/contoso.com/sandbox', authMode: 'OAuth', environmentName: 'sandbox', tenantId: 'contoso.com',
    }));
    expect(oauthSaas).toMatchObject({ kind: 'saas', environment: 'sandbox' });
  });

  it('names the central-config connection when one was selected', () => {
    const t = describeConnectionTarget(makeTestBCConfig(), { connectionName: 'local', source: 'env', configPath: '/x', injected: [] } as never);
    expect(t.connection).toEqual({ name: 'local', source: 'env' });
  });
});

describe('targetHint', () => {
  it('reads as one line with the company state', () => {
    const onPrem = describeConnectionTarget(makeTestBCConfig({ baseUrl: 'http://bc29/BC' }));
    expect(targetHint(onPrem, { active: null, odataDefault: null })).toBe('on-premises http://bc29/BC (tenant default), company: not yet known');
    expect(targetHint(describeConnectionTarget(saasConfig()), { active: 'CRONUS', odataDefault: 'Other' }))
      .toBe('BC Online environment "sandbox" (tenant contoso.com), company: CRONUS (active), API company: Other');
    const microsoft = describeConnectionTarget(makeTestBCConfig({ ...saasConfig(), authMode: 'SaasToken' }));
    expect(microsoft).toMatchObject({ kind: 'saas', authMode: 'SaasToken' });
    expect(targetHint(microsoft, { active: null, odataDefault: null }))
      .toBe('BC Online environment "sandbox" (tenant contoso.com, BC_AUTH=microsoft), company: not yet known');
  });
});

describe('ConnectionInfoOperation', () => {
  it('reports the session state and company live, and fits its output schema', async () => {
    let session: { isAlive: boolean; companyName: string } | null = null;
    const op = new ConnectionInfoOperation(describeConnectionTarget(makeTestBCConfig()), () => connectionState(() => session, undefined));

    const before = await op.execute();
    expect(before.ok && before.value).toMatchObject({ session: 'not started', company: { active: null, odataDefault: null } });
    expect(before.ok && before.value.summary).toContain('company: not yet known');

    session = { isAlive: true, companyName: 'CRONUS' };
    const open = await op.execute();
    expect(open.ok && open.value).toMatchObject({ session: 'open', company: { active: 'CRONUS' } });
    expect(ConnectionInfoOutputSchema.safeParse(open.ok && open.value).success).toBe(true);

    session = { isAlive: false, companyName: 'CRONUS' };
    const lost = await op.execute();
    expect(lost.ok && lost.value).toMatchObject({ session: 'lost', company: { active: null } });
  });
});

describe('MCPHandler: details.connection on connection and sign-in errors', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const tool = (execute: ToolDefinition['execute']): ToolDefinition => ({
    name: 'bc_x', description: 'x', inputSchema: { type: 'object', properties: {} }, zodSchema: z.object({}),
    execute, annotations: { readOnlyHint: true, openWorldHint: false },
  });
  const call = async (execute: ToolDefinition['execute'], hint?: () => string) => {
    const handler = new MCPHandler([tool(execute)], logger as never, [], hint ? { connectionHint: hint } : undefined);
    const res = await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bc_x', arguments: {} } });
    return errorBody(res.result).error;
  };
  const HINT = 'on-premises http://bc29/BC (tenant default), company: not yet known';

  it('adds it to a returned ENDPOINT_UNREACHABLE and a thrown AUTHENTICATION_FAILED', async () => {
    const unreachable = await call(async () => ({ ok: false, error: new ConnectionError('connect ECONNREFUSED') }), () => HINT);
    expect(unreachable).toMatchObject({ code: 'ENDPOINT_UNREACHABLE', details: { connection: HINT } });
    const auth = await call(async () => { throw new AuthenticationError('401'); }, () => HINT);
    expect(auth).toMatchObject({ code: 'AUTHENTICATION_FAILED', details: { connection: HINT } });
  });

  it('adds it to SIGN_IN_REQUIRED and to a SESSION_LOST whose reconnect failed', async () => {
    const signIn = await call(async () => { throw new SignInRequiredError('sign in', { openedWindow: true, reason: 'x' }); }, () => HINT);
    expect(signIn.details.connection).toBe(HINT);
    const lost = await call(async () => { throw new SessionLostError('lost', [], { reconnectFailed: true }); }, () => HINT);
    expect(lost.details.connection).toBe(HINT);
  });

  it('leaves other errors, a recovered SESSION_LOST, and a handler without a hint alone', async () => {
    const recovered = await call(async () => { throw new SessionLostError('lost', ['pc:1']); }, () => HINT);
    expect(recovered.details.connection).toBeUndefined();
    const other = await call(async () => ({ ok: false, error: { code: 'ACTION_NOT_FOUND', message: 'no' } }), () => HINT);
    expect(other.details.connection).toBeUndefined();
    const noHint = await call(async () => ({ ok: false, error: new ConnectionError('x') }));
    expect(noHint.details.connection).toBeUndefined();
  });
});
