/**
 * One tab, one user (Phase 6 M3): cookies are shared by every tab of the browser, so a refresh or
 * a slow answer can belong to somebody else. Real token store, session and API client; the server
 * is mocked at fetch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { header, json, mockFetch, problem } from '@/test/fetch-mock';
import { api } from '../api/client';
import { reportUnreachable, watchConnectivity } from '../net/connectivity';
import { csrfToken } from './csrf';
import { logout, refreshSession } from './session';
import {
  clearAccessToken,
  getAccessToken,
  onAccessTokenChange,
  setAccessToken,
} from './token-store';

const later = (ms = 900_000) => new Date(Date.now() + ms).toISOString();
const sessionOf = (id: string) => ({ accessToken: `at-${id}`, expiresAt: later(), user: { id } });
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  clearAccessToken();
  document.cookie = 'ss_csrf=c; path=/';
});

describe('refreshing', () => {
  it('another account’s answer is not used: this tab’s session ends as switched', async () => {
    mockFetch(() => json(200, sessionOf('b')));
    setAccessToken('at-a', later(), 'a');
    const seen: unknown[] = [];
    const off = onAccessTokenChange((t, loss) => seen.push([t, loss]));
    await expect(refreshSession()).resolves.toBeNull();
    off();
    expect(getAccessToken()).toBeNull();
    expect(seen).toEqual([[null, 'switched']]); // never announced b's token
  });

  it('the same account’s answer renews it', async () => {
    mockFetch(() => json(200, sessionOf('a')));
    setAccessToken('old', later(), 'a');
    await refreshSession();
    expect(getAccessToken()).toMatchObject({ token: 'at-a', userId: 'a' });
  });

  it.each([
    ['success', () => json(200, sessionOf('a'))],
    ['refusal', () => problem(401, 'INVALID_REFRESH_TOKEN')],
  ])(
    'an answer (%s) overtaken by a sign-in of someone else changes nothing',
    async (_n, answer) => {
      const d = deferred<Response>();
      mockFetch(() => d.promise);
      setAccessToken('at-a', later(), 'a');
      const refresh = refreshSession();
      clearAccessToken();
      setAccessToken('at-b', later(), 'b');
      d.resolve(answer());
      await expect(refresh).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
      expect(getAccessToken()).toMatchObject({ token: 'at-b', userId: 'b' });
    },
  );

  it('an answer arriving after a sign-out does not bring the session back', async () => {
    const d = deferred<Response>();
    mockFetch(() => d.promise);
    setAccessToken('at-a', later(), 'a');
    const refresh = refreshSession();
    clearAccessToken();
    d.resolve(json(200, sessionOf('a')));
    await expect(refresh).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(getAccessToken()).toBeNull();
  });
});

describe('API calls', () => {
  it('an answer for the previous user is not handed back once someone else is signed in', async () => {
    const d = deferred<Response>();
    mockFetch(() => d.promise);
    setAccessToken('at-a', later(), 'a');
    const call = api('/api/v1/me');
    clearAccessToken();
    setAccessToken('at-b', later(), 'b');
    d.resolve(json(200, { secret: 'of a' }));
    await expect(call).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
  });

  it('is never sent with another user’s token when the refresh before it changes accounts', async () => {
    const calls = mockFetch(() => json(200, sessionOf('b')));
    setAccessToken('at-a', later(1_000), 'a'); // about to expire
    await expect(api('/api/v1/x', { body: { by: 'a' } })).rejects.toMatchObject({
      code: 'SESSION_CHANGED',
    });
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/auth/refresh']);
  });

  it('nor retried with it after a 401', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/refresh') ? json(200, sessionOf('b')) : problem(401, 'UNAUTHENTICATED'),
    );
    setAccessToken('at-a', later(), 'a');
    await expect(api('/api/v1/x', { body: {} })).rejects.toMatchObject({ status: 401 });
    const sent = calls.filter((c) => c.url === '/api/v1/x');
    expect(sent.map((c) => header(c, 'Authorization'))).toEqual(['Bearer at-a']);
  });

  it('offline, authenticated calls are refused without a request; signing in is not', async () => {
    const calls = mockFetch(() => json(200, {}));
    setAccessToken('at-a', later(), 'a');
    const stop = watchConnectivity({ verify: async () => undefined });
    reportUnreachable();
    await expect(api('/api/v1/x', { body: {} })).rejects.toMatchObject({ code: 'OFFLINE' });
    await expect(api('/api/v1/me')).rejects.toMatchObject({ code: 'OFFLINE' });
    expect(calls).toEqual([]);
    await api('/api/v1/auth/login', { body: {}, auth: false });
    expect(calls).toHaveLength(1);
    stop();
  });
});

describe('signing out', () => {
  it.each([
    ['cannot be reached', () => Promise.reject(new TypeError('offline'))],
    ['fails', () => json(503)],
  ])('when the server %s, this browser still can’t restore the session', async (_n, answer) => {
    const calls = mockFetch(answer as () => Response);
    setAccessToken('at-a', later(), 'a');
    await expect(logout()).resolves.toBeUndefined();
    expect(getAccessToken()).toBeNull();
    expect(csrfToken()).toBeNull();
    const before = calls.length;
    await expect(refreshSession()).resolves.toBeNull();
    expect(calls).toHaveLength(before); // nothing even asked
  });

  it('waits for a refresh under way, so its cookies can’t arrive after the sign-out', async () => {
    let tail: Promise<unknown> = Promise.resolve();
    const request = vi.fn((_n: string, fn: () => Promise<unknown>) => {
      const run = tail.then(fn, fn);
      tail = run.catch(() => undefined);
      return run;
    });
    Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    const d = deferred<Response>();
    const calls = mockFetch((url) =>
      url.endsWith('/refresh') ? d.promise : new Response(null, { status: 204 }),
    );
    setAccessToken('at-a', later(), 'a');
    const refresh = refreshSession();
    const out = logout();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/auth/refresh']);
    d.resolve(json(200, sessionOf('a')));
    await refresh;
    await out;
    expect(calls.at(-1)!.url).toBe('/api/v1/auth/logout');
    expect(getAccessToken()).toBeNull();
    Reflect.deleteProperty(navigator, 'locks');
  });
});
