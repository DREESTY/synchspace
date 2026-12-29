import { refreshSession } from '../auth/session';
import { getAccessToken, isExpiring, sessionEpoch } from '../auth/token-store';
import { getConnectivity, reportUnreachable } from '../net/connectivity';
import { ApiError } from './errors';

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  /** Send the bearer token (default true). Public auth endpoints pass false. */
  auth?: boolean;
  signal?: AbortSignal;
}

/**
 * JSON fetch against the same-origin `/api` proxy. Authenticated calls attach the in-memory
 * access token, refresh it first when it is about to expire, and retry once after a 401.
 *
 * Phase 6 M3: authenticated calls are refused while the app is offline or not yet verified, and
 * belong to the user who made them: never sent with another user's token, and an answer that
 * arrives after the session ended or changed is not handed back (it would land in the next
 * user's cache).
 */
export async function api<T>(path: string, opts: ApiOptions = {}): Promise<T> {
  const auth = opts.auth ?? true;
  if (auth && getConnectivity() !== 'online') throw ApiError.offline();
  if (auth && isExpiring(getAccessToken())) {
    const caller = getAccessToken()?.userId ?? null;
    await refreshSession();
    if (caller !== null && getAccessToken()?.userId !== caller) throw ApiError.sessionChanged();
  }
  const epoch = sessionEpoch();
  let res = await send(path, opts, auth);
  if (auth && res.status === 401 && sessionEpoch() === epoch) {
    const refreshed = await refreshSession();
    if (refreshed) res = await send(path, opts, auth);
  }
  if (!res.ok) throw await ApiError.fromResponse(res);
  if (auth) assertSession(epoch);
  if (res.status === 204 || res.headers.get('Content-Length') === '0') return undefined as T;
  const text = await res.text();
  if (auth) assertSession(epoch); // again: the body can take a while
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * For work of several requests: take `sessionEpoch()` once the first is answered (it may itself
 * have restored the session) and call this before each further one.
 * Without it the later requests would go out as whoever is signed in by then.
 */
export function assertSession(epoch: number): void {
  if (sessionEpoch() !== epoch) throw ApiError.sessionChanged();
}

async function send(path: string, opts: ApiOptions, auth: boolean): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const token = auth ? getAccessToken() : null;
  if (token) headers.Authorization = `Bearer ${token.token}`;
  try {
    return await fetch(path, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers,
      body: opts.body === undefined ? null : JSON.stringify(opts.body),
      credentials: 'same-origin',
      cache: 'no-store',
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    if (auth) reportUnreachable();
    throw ApiError.network();
  }
}
