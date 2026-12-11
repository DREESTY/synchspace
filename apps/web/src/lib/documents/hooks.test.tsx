import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, mockFetch } from '@/test/fetch-mock';
import { setAccessToken } from '../auth/token-store';
import {
  docKeys,
  newDocumentId,
  useCreateDocument,
  useRevokeAccess,
  useTrashDocument,
} from './hooks';

const WS = 'ws-1';

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe('document hooks', () => {
  beforeEach(() => setAccessToken('at', new Date(Date.now() + 600_000).toISOString()));

  it('re-sends the same client id when a create is retried', async () => {
    let n = 0;
    const calls = mockFetch(() => {
      n++;
      if (n === 1) throw new TypeError('offline'); // the first attempt never reaches the server
      return json(201, { id: 'x', title: 'T' });
    });
    const client = new QueryClient({ defaultOptions: { mutations: { retry: 1, retryDelay: 0 } } });
    const { result } = renderHook(() => useCreateDocument(WS), { wrapper: wrapper(client) });
    const id = newDocumentId();
    result.current.mutate({ id, title: 'T' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(calls).toHaveLength(2);
    const ids = calls.map((c) => (JSON.parse(c.init.body as string) as { id: string }).id);
    expect(ids).toEqual([id, id]);
  });

  it('drops the cached page and refreshes the tree after trashing', async () => {
    mockFetch(() => json(204));
    const client = new QueryClient();
    client.setQueryData(docKeys.detail(WS, 'd'), { id: 'd' });
    client.setQueryData(docKeys.children(WS, null), { pages: [], pageParams: [] });
    const { result } = renderHook(() => useTrashDocument(WS), { wrapper: wrapper(client) });
    result.current.mutate('d');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(client.getQueryData(docKeys.detail(WS, 'd'))).toBeUndefined();
    expect(client.getQueryState(docKeys.children(WS, null))?.isInvalidated).toBe(true);
  });

  it('refreshes every document query after a sharing change, even a failed one', async () => {
    mockFetch(() => json(404, { status: 404, code: 'DOCUMENT_NOT_FOUND', detail: 'x' }));
    const client = new QueryClient();
    client.setQueryData(docKeys.detail(WS, 'd'), { id: 'd' });
    client.setQueryData(docKeys.access(WS, 'd'), { documentId: 'd' });
    const { result } = renderHook(() => useRevokeAccess(WS), { wrapper: wrapper(client) });
    result.current.mutate({ id: 'd', userId: 'u' });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(client.getQueryState(docKeys.detail(WS, 'd'))?.isInvalidated).toBe(true);
    expect(client.getQueryState(docKeys.access(WS, 'd'))?.isInvalidated).toBe(true);
  });
});
