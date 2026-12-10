import { useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json } from '@/test/fetch-mock';
import '@/test/render';
import { mockApi, testClient } from '@/test/workspace';
import { ApiError } from './api/errors';
import { AuthProvider, useAuth } from './auth/auth-context';
import { QueryProvider, shouldRetry } from './query';

const err = (status: number) => new ApiError(status, 'X', 'x');

describe('shouldRetry', () => {
  it('retries network failures and server errors at most twice', () => {
    expect(shouldRetry(0, new TypeError('offline'))).toBe(true);
    expect(shouldRetry(1, err(503))).toBe(true);
    expect(shouldRetry(2, err(503))).toBe(false);
  });
  it('never retries client errors such as 403/404/409', () => {
    for (const s of [400, 401, 403, 404, 409]) expect(shouldRetry(0, err(s))).toBe(false);
  });
});

describe('QueryProvider', () => {
  it('keeps the cache when the session is restored, and clears it on sign-out', async () => {
    let fetched = 0;
    mockApi((url) => {
      if (url.pathname === '/api/v1/thing') {
        fetched++;
        return json(200, { n: fetched });
      }
      return undefined;
    });
    function Probe() {
      const { status, logout } = useAuth();
      const q = useQuery({
        queryKey: ['thing'],
        queryFn: () => fetch('/api/v1/thing').then((r) => r.json()),
      });
      return (
        <>
          <p>{status}</p>
          <p>{q.data ? 'loaded' : 'empty'}</p>
          <button onClick={() => void logout()}>out</button>
        </>
      );
    }
    const client = testClient();
    render(
      <AuthProvider>
        <QueryProvider client={client}>
          <Probe />
        </QueryProvider>
      </AuthProvider>,
    );
    expect(await screen.findByText('authenticated')).toBeInTheDocument();
    expect(await screen.findByText('loaded')).toBeInTheDocument();
    expect(fetched).toBe(1);

    await userEvent.setup().click(screen.getByRole('button', { name: 'out' }));
    await waitFor(() =>
      expect(client.getQueryCache().find({ queryKey: ['thing'] })?.state.data).not.toEqual({
        n: 1,
      }),
    );
  });
});
