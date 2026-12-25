import { afterEach, describe, expect, it, vi } from 'vitest';
import { NTLMAuthProvider } from '../../src/connection/auth/ntlm-provider.js';
import { createNullLogger } from '../../src/core/logger.js';

const provider = () => new NTLMAuthProvider(
  { baseUrl: 'http://bc/BC', username: 'u', password: 'p', tenantId: 'default' }, createNullLogger());

afterEach(() => vi.unstubAllGlobals());

describe('NTLMAuthProvider sign-in page', () => {
  it('posts the antiforgery token of the login form', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/csrf')) return Response.json({ csrfToken: 'csrf' });
      if (init.method === 'POST') {
        bodies.push(String(init.body));
        return new Response(null, { status: 302 });
      }
      // The input as BC 28.3 writes it.
      return new Response('<form><input name="userName" value="" />'
        + '<input name="__RequestVerificationToken" type="hidden" value="CfDJ8a-_b&#x2B;c" /></form>');
    });

    const result = await provider().authenticate();

    expect(result.ok).toBe(true);
    expect(new URLSearchParams(bodies[0]).get('__RequestVerificationToken')).toBe('CfDJ8a-_b+c');
  });

  it('fails when the page has no token', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html></html>'));
    const result = await provider().authenticate();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('__RequestVerificationToken');
  });
});
