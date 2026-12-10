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
  // `undefined` until the session is first resolved; restoring it on load is not a user change.
  const previous = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (status === 'loading') return;
    // Sign-out or another account: drop the previous user's data.
    if (previous.current !== undefined && previous.current !== userId) qc.clear();
    previous.current = userId;
  }, [status, userId, qc]);
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}
