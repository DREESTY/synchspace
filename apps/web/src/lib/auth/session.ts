import type { AuthResponse } from '@syncspace/shared';
import { ApiError } from '../api/errors';
import { reportUnreachable } from '../net/connectivity';
import { csrfToken, dropCsrfCookie } from './csrf';
import { clearAccessToken, getAccessToken, sessionEpoch, setAccessToken } from './token-store';

const LOCK_NAME = 'syncspace-auth-refresh';
const CHANNEL_NAME = 'syncspace-auth';

export type AuthBroadcast =
  /** `discard`: the user agreed to lose changes that never reached the server. */
  | { type: 'logout'; discard?: boolean }
  /** `userId`: who signed in, so tabs of another user stop at once. */
  | { type: 'login'; userId?: string };

let inflight: Promise<AuthResponse | null> | null = null;

/** Retries after a network or gateway failure, well inside the backend's 30 s retry window. */
const RETRY_DELAYS_MS = [250, 1000];
const RETRYABLE_STATUS = new Set([502, 503, 504]);

/**
 * Exchanges the refresh cookie for a new access token. Refresh tokens rotate on every use and a
 * replayed one revokes the session, so refreshes must never overlap:
 *  - within a tab, concurrent callers share one in-flight request;
 *  - across tabs, the Web Locks API serialises them, so each tab sends the cookie its
 *    predecessor just rotated.
 * Resolves to null when there is no valid session; rejects on network/server errors (the
 * session may still be fine, so callers shouldn't treat that as a logout).
 *
 * The cookie is the browser's, not this tab's (Phase 6 M3): if the answer is for another account
 * than the one this tab is signed in as, that account's token is not used and this tab's session
 * ends (`switched`). An answer that arrives after the session ended or changed is dropped.
 */
export function refreshSession(): Promise<AuthResponse | null> {
  if (!inflight) {
    inflight = withRefreshLock(postRefresh).finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Also held while signing in or out: neither may overlap a refresh, which would swap cookies. */
export function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? (locks.request(LOCK_NAME, fn) as Promise<T>) : fn();
}

async function postRefresh(): Promise<AuthResponse | null> {
  const started = sessionEpoch();
  const csrf = csrfToken();
  if (!csrf) {
    clearAccessToken(); // never signed in on this browser (or signed out): skip the round trip
    return null;
  }
  let res: Response | undefined;
  // A refresh whose response is lost (dropped connection, gateway error) may still have rotated
  // the token server-side. Retrying promptly, with the same cookies, falls inside the backend's
  // retry window and receives the same successor instead of looking like token reuse.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch('/api/v1/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'X-CSRF-Token': csrfToken() ?? csrf },
      });
      if (!RETRYABLE_STATUS.has(res.status) || attempt >= RETRY_DELAYS_MS.length) break;
    } catch {
      if (attempt >= RETRY_DELAYS_MS.length) {
        reportUnreachable();
        throw ApiError.network();
      }
    }
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
  }
  const body = res.ok ? ((await res.json()) as AuthResponse) : null;
  if (sessionEpoch() !== started) throw ApiError.sessionChanged();
  if (body) {
    const mine = getAccessToken()?.userId;
    if (mine && mine !== body.user.id) {
      clearAccessToken('switched');
      return null;
    }
    setAccessToken(body.accessToken, body.expiresAt, body.user.id);
    return body;
  }
  if (res.status === 401 || res.status === 403) {
    clearAccessToken();
    return null;
  }
  throw await ApiError.fromResponse(res);
}

/**
 * Ends this browser's session: server-side when the server can be reached, and in every tab
 * either way. Never rejects. When the server could not be told, the readable cookie is removed
 * here, so this browser can't restore the session; the server's copy lives on until it expires or
 * is ended from another device.
 */
export async function logout(opts: { discard?: boolean } = {}): Promise<void> {
  try {
    await withRefreshLock(async () => {
      const csrf = csrfToken();
      if (!csrf) return;
      let ended = false;
      try {
        const res = await fetch('/api/v1/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-CSRF-Token': csrf },
        });
        ended = res.ok;
      } catch {
        // offline: handled below
      }
      if (!ended) dropCsrfCookie();
    });
  } finally {
    clearAccessToken();
    broadcast({ type: 'logout', ...(opts.discard ? { discard: true } : {}) });
  }
}

export function broadcast(message: AuthBroadcast): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const ch = new BroadcastChannel(CHANNEL_NAME);
  ch.postMessage(message);
  ch.close();
}

export function subscribe(listener: (m: AuthBroadcast) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(CHANNEL_NAME);
  ch.onmessage = (e: MessageEvent<AuthBroadcast>) => listener(e.data);
  return () => ch.close();
}
