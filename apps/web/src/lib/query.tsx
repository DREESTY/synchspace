'use client';

import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from './api/errors';
import { useAuth } from './auth/auth-context';
import { onAccessTokenChange } from './auth/token-store';
import { getConnectivity, subscribeConnectivity } from './net/connectivity';

/** Retry only what can succeed on retry: network failures and server errors, never 4xx. */
export function shouldRetry(failureCount: number, err: unknown): boolean {
  if (failureCount >= 2) return false;
  if (!(err instanceof ApiError)) return true;
  if (err.code === 'SESSION_CHANGED' || err.code === 'OFFLINE') return false;
  return err.status === 0 || err.status >= 500;
}

// Queries wait while the app is offline or not verified yet, not merely while the browser has no
// network (Phase 6 M3); what is cached stays on screen.
onlineManager.setEventListener((setOnline) =>
  subscribeConnectivity(() => setOnline(getConnectivity() === 'online')),
);

/** Pages opened earlier stay readable through a long outage (memory only, one user's). */
const KEEP_CACHED_MS = 24 * 60 * 60_000;

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        staleTime: 30_000,
        gcTime: KEEP_CACHED_MS,
        refetchOnWindowFocus: true,
      },
      // Never parked until the network returns: by then someone else may be signed in. Offline,
      // the API client refuses them at once and says why.
      mutations: { retry: false, networkMode: 'always' },
    },
  });
}

/**
 * Server state cache. It is scoped to the signed-in user: when the user changes or signs out,
 * everything cached for the previous user is dropped so nothing leaks across accounts.
 */
export function QueryProvider({ children, client }: { children: ReactNode; client?: QueryClient }) {
  const [qc] = useState(() => client ?? makeQueryClient());
  const { user, status } = useAuth();
  const userId = status === 'authenticated' ? (user?.id ?? null) : null;
  // The last signed-in user; `null` until someone has been. Restoring a session (or recovering
  // from a failed restore) and a first sign-in are not user changes.
  const previous = useRef<string | null>(null);
  // The moment the session ends or changes user, before anything renders for the next one: every
  // cached answer is emptied and requests under way are abandoned.
  useEffect(() => {
    let last: string | null = null;
    return onAccessTokenChange((t) => {
      if (!t || (last !== null && t.userId !== last)) {
        qc.getMutationCache().clear();
        for (const q of qc.getQueryCache().getAll()) q.reset();
      }
      last = t?.userId ?? null;
    });
  }, [qc]);
  // Back online and verified: what is on screen may have changed, access included.
  useEffect(() => {
    let was = getConnectivity();
    return subscribeConnectivity(() => {
      const now = getConnectivity();
      if (now === 'online' && was !== 'online') void qc.invalidateQueries();
      was = now;
    });
  }, [qc]);
  useEffect(() => {
    if (status === 'loading' || status === 'error') return;
    // Sign-out or another account: drop the previous user's data. `resetQueries` empties every
    // query but keeps mounted ones subscribed (they refetch for the new user); `clear()` would
    // strand them in a pending state.
    if (previous.current !== null && previous.current !== userId) {
      qc.getMutationCache().clear();
      void qc.resetQueries();
    }
    if (userId !== null) previous.current = userId;
    else if (status === 'anonymous') previous.current = null;
  }, [status, userId, qc]);
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}
