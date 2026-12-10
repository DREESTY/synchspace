import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { header, json, mockFetch, problem } from '@/test/fetch-mock';

type SessionModule = typeof import('./session');
type StoreModule = typeof import('./token-store');

/** A fresh copy of the auth modules = a separate browser tab sharing the cookie jar. */
async function openTab(): Promise<SessionModule & StoreModule> {
  vi.resetModules();
  const session = await import('./session');
  const store = await import('./token-store');
  return { ...session, ...store };
}

const auth = (token: string) => ({
  accessToken: token,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  user: { id: 'u1', email: 'a@example.com', username: 'ada', fullName: 'Ada', emailVerified: true },
});

function installSerialisingLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  const request = vi.fn((_name: string, fn: () => Promise<unknown>) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  return request;
}

/**
 * Server double with real rotation + reuse detection. The "HttpOnly cookie" is read when the
 * request is sent and replaced when the response arrives, like a browser cookie jar.
 */
function rotatingServer() {
  const state = { cookie: 'rt-0', counter: 0, revoked: false, reuse: 0 };
  const calls = mockFetch(async (url) => {
    if (!url.endsWith('/api/v1/auth/refresh')) return json(404);
    const presented = state.cookie;
    await new Promise((r) => setTimeout(r, 5)); // network latency
    if (state.revoked) return problem(401, 'INVALID_REFRESH_TOKEN');
    if (presented !== `rt-${state.counter}`) {
      state.revoked = true;
      state.reuse++;
      return problem(401, 'INVALID_REFRESH_TOKEN');
    }
    state.counter++;
    state.cookie = `rt-${state.counter}`;
    return json(200, auth(`at-${state.counter}`));
  });
  return { state, calls };
}

describe('refreshSession', () => {
  beforeEach(() => {
    document.cookie = 'ss_csrf=csrf-1; path=/';
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'locks');
  });

  it('skips the network when there is no session cookie', async () => {
    document.cookie = 'ss_csrf=; Max-Age=0; path=/';
    const calls = mockFetch(() => json(200, auth('x')));
    const tab = await openTab();
    await expect(tab.refreshSession()).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('sends the CSRF header and stores the token only in memory', async () => {
    const calls = mockFetch(() => json(200, auth('at-1')));
    const tab = await openTab();
    const res = await tab.refreshSession();
    expect(res?.user.username).toBe('ada');
    expect(tab.getAccessToken()?.token).toBe('at-1');
    expect(calls[0]!.init.method).toBe('POST');
    expect(header(calls[0]!, 'X-CSRF-Token')).toBe('csrf-1');
    expect(calls[0]!.init.credentials).toBe('same-origin');
    expect(JSON.stringify(localStorage)).not.toContain('at-1');
    expect(JSON.stringify(sessionStorage)).not.toContain('at-1');
    expect(document.cookie).not.toContain('at-1');
  });

  it('collapses concurrent refreshes in one tab into a single request', async () => {
    const { calls, state } = rotatingServer();
    const tab = await openTab();
    const [a, b, c] = await Promise.all([
      tab.refreshSession(),
      tab.refreshSession(),
      tab.refreshSession(),
    ]);
    expect(calls).toHaveLength(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(state.reuse).toBe(0);
  });

  it('serialises refreshes across tabs with Web Locks so rotation never looks like reuse', async () => {
    const locks = installSerialisingLocks();
    const { state } = rotatingServer();
    const tab1 = await openTab();
    const tab2 = await openTab();
    const [r1, r2] = await Promise.all([tab1.refreshSession(), tab2.refreshSession()]);
    expect(r1?.accessToken).toBe('at-1');
    expect(r2?.accessToken).toBe('at-2');
    expect(state.reuse).toBe(0);
    expect(locks).toHaveBeenCalledWith('syncspace-auth-refresh', expect.any(Function));
  });

  it('without serialisation the same race would trip reuse detection (control)', async () => {
    const { state } = rotatingServer();
    const tab1 = await openTab();
    const tab2 = await openTab();
    const results = await Promise.all([tab1.refreshSession(), tab2.refreshSession()]);
    expect(state.reuse).toBe(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
  });

  it('treats 401/403 as signed out but rethrows transient failures', async () => {
    mockFetch(() => problem(401, 'INVALID_REFRESH_TOKEN'));
    let tab = await openTab();
    tab.setAccessToken('old', new Date(Date.now() + 60_000).toISOString());
    await expect(tab.refreshSession()).resolves.toBeNull();
    expect(tab.getAccessToken()).toBeNull();

    mockFetch(() => problem(503, 'UNAVAILABLE'));
    tab = await openTab();
    tab.setAccessToken('kept', new Date(Date.now() + 60_000).toISOString());
    await expect(tab.refreshSession()).rejects.toMatchObject({ status: 503 });
    expect(tab.getAccessToken()?.token).toBe('kept');

    mockFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    tab = await openTab();
    await expect(tab.refreshSession()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('retries a refresh whose response was lost, with the same cookies', async () => {
    let n = 0;
    const calls = mockFetch(() => {
      n++;
      return n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : json(200, auth('at-2'));
    });
    const tab = await openTab();
    await expect(tab.refreshSession()).resolves.toMatchObject({ accessToken: 'at-2' });
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => header(c, 'X-CSRF-Token'))).toEqual(['csrf-1', 'csrf-1']);
  });

  it('retries gateway errors but not client errors', async () => {
    let n = 0;
    const calls = mockFetch(() =>
      ++n < 3 ? problem(502, 'BAD_GATEWAY') : json(200, auth('at-3')),
    );
    let tab = await openTab();
    await expect(tab.refreshSession()).resolves.toMatchObject({ accessToken: 'at-3' });
    expect(calls).toHaveLength(3);

    const once = mockFetch(() => problem(401, 'INVALID_REFRESH_TOKEN'));
    tab = await openTab();
    await expect(tab.refreshSession()).resolves.toBeNull();
    expect(once).toHaveLength(1);
  });

  it('logout calls the API with CSRF, clears memory and notifies other tabs', async () => {
    const calls = mockFetch(() => new Response(null, { status: 204 }));
    const tab = await openTab();
    const other = await openTab();
    const received: unknown[] = [];
    const unsubscribe = other.subscribe((m) => received.push(m));
    tab.setAccessToken('at', new Date(Date.now() + 60_000).toISOString());
    await tab.logout();
    expect(calls[0]!.url).toBe('/api/v1/auth/logout');
    expect(header(calls[0]!, 'X-CSRF-Token')).toBe('csrf-1');
    expect(tab.getAccessToken()).toBeNull();
    await vi.waitFor(() => expect(received).toEqual([{ type: 'logout' }]));
    unsubscribe();
  });
});
