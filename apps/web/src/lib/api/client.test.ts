import { beforeEach, describe, expect, it, vi } from 'vitest';
import { header, json, mockFetch, problem } from '@/test/fetch-mock';

async function load() {
  vi.resetModules();
  const client = await import('./client');
  const store = await import('../auth/token-store');
  return { ...client, ...store };
}

const later = (ms: number) => new Date(Date.now() + ms).toISOString();

describe('api client', () => {
  beforeEach(() => {
    document.cookie = 'ss_csrf=csrf-1; path=/';
  });

  it('attaches the in-memory bearer token', async () => {
    const calls = mockFetch(() => json(200, { ok: true }));
    const m = await load();
    m.setAccessToken('at-live', later(10 * 60_000));
    await expect(m.api('/api/v1/me')).resolves.toEqual({ ok: true });
    expect(header(calls[0]!, 'Authorization')).toBe('Bearer at-live');
  });

  it('never sends a bearer token to public auth endpoints', async () => {
    const calls = mockFetch(() => json(202, { message: 'ok' }));
    const m = await load();
    m.setAccessToken('at-live', later(10 * 60_000));
    await m.api('/api/v1/auth/forgot-password', { body: { email: 'a@b.co' }, auth: false });
    expect(header(calls[0]!, 'Authorization')).toBeUndefined();
  });

  it('refreshes once on 401 and retries with the new token', async () => {
    let refreshes = 0;
    const calls = mockFetch((url, init) => {
      if (url.endsWith('/auth/refresh')) {
        refreshes++;
        return json(200, { accessToken: 'at-new', expiresAt: later(15 * 60_000), user: {} });
      }
      const auth = (init.headers as Record<string, string>).Authorization;
      return auth === 'Bearer at-new' ? json(200, { ok: 1 }) : problem(401, 'UNAUTHENTICATED');
    });
    const m = await load();
    m.setAccessToken('at-revoked', later(10 * 60_000));
    await expect(m.api('/api/v1/me')).resolves.toEqual({ ok: 1 });
    expect(refreshes).toBe(1);
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/me', '/api/v1/auth/refresh', '/api/v1/me']);
  });

  it('gives up after one failed refresh instead of looping', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/auth/refresh')
        ? problem(401, 'INVALID_REFRESH_TOKEN')
        : problem(401, 'UNAUTHENTICATED'),
    );
    const m = await load();
    m.setAccessToken('at-revoked', later(10 * 60_000));
    await expect(m.api('/api/v1/me')).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(2);
    expect(m.getAccessToken()).toBeNull();
  });

  it('refreshes proactively when the token is about to expire', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/auth/refresh')
        ? json(200, { accessToken: 'at-fresh', expiresAt: later(15 * 60_000), user: {} })
        : json(200, {}),
    );
    const m = await load();
    m.setAccessToken('at-old', later(5_000));
    await m.api('/api/v1/me');
    expect(calls[0]!.url).toBe('/api/v1/auth/refresh');
    expect(header(calls[1]!, 'Authorization')).toBe('Bearer at-fresh');
  });

  it('handles 204 and maps network failures', async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    let m = await load();
    m.setAccessToken('at', later(10 * 60_000));
    await expect(m.api('/api/v1/me/sessions/x', { method: 'DELETE' })).resolves.toBeUndefined();

    mockFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    m = await load();
    await expect(m.api('/api/v1/auth/login', { body: {}, auth: false })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });
});
