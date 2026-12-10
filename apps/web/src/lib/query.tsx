'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from './api/errors';
import { useAuth } from './auth/auth-context';

/** Retry only what can succeed on retry: network failures and server errors, never 4xx. */
export function shouldRetry(failureCount: number, err: unknown): boolean {
  if (failureCount >= 2) return false;
  return !(err instanceof ApiError) || err.status === 0 || err.status >= 500;
}

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry, staleTime: 30_000, refetchOnWindowFocus: true },
      mutations: { retry: false },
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
