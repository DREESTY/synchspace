import { refreshSession } from '../auth/session';
import { getAccessToken, isExpiring } from '../auth/token-store';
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
 */
export async function api<T>(path: string, opts: ApiOptions = {}): Promise<T> {
  const auth = opts.auth ?? true;
  if (auth && isExpiring(getAccessToken())) {
    await refreshSession();
  }
  let res = await send(path, opts, auth);
  if (auth && res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) res = await send(path, opts, auth);
  }
  if (!res.ok) throw await ApiError.fromResponse(res);
  if (res.status === 204 || res.headers.get('Content-Length') === '0') return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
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
    throw ApiError.network();
  }
}
