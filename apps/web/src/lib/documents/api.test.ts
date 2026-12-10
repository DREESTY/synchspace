import { beforeEach, describe, expect, it } from 'vitest';
import { json, mockFetch, problem, type MockCall } from '@/test/fetch-mock';
import { setAccessToken } from '../auth/token-store';
import { ApiError } from '../api/errors';
import { documentApi } from './api';
import { documentErrorMessage } from './errors';

const WS = 'ws-1';
const later = () => new Date(Date.now() + 10 * 60_000).toISOString();
const body = (c: MockCall) => (c.init.body ? JSON.parse(c.init.body as string) : undefined);

describe('documentApi', () => {
  let calls: MockCall[];
  beforeEach(() => {
    setAccessToken('at', later());
    calls = mockFetch((url, init) =>
      init.method === 'GET'
        ? json(200, { items: [] })
        : init.method === 'DELETE'
          ? json(204)
          : json(200, {}),
    );
  });

  it('calls each endpoint with the right method, path and body', async () => {
    await documentApi.children(WS);
    await documentApi.children(WS, { parentId: 'p', cursor: 'c', limit: 10 });
    await documentApi.get(WS, 'd');
    await documentApi.create(WS, { id: 'new', parentId: 'p', title: 'T' });
    await documentApi.update(WS, 'd', { title: 'T2', version: 3 });
    await documentApi.move(WS, 'd', { parentId: 'p', afterId: 'a', version: 4 });
    await documentApi.trash(WS, 'd');
    await documentApi.restore(WS, 'd');
    await documentApi.purge(WS, 'd');
    await documentApi.trashList(WS, { cursor: 'c' });
    await documentApi.recent(WS);
    await documentApi.recordVisit(WS, 'd');
    const base = '/api/v1/workspaces/ws-1/documents';
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `GET ${base}`,
      `GET ${base}?parentId=p&cursor=c&limit=10`,
      `GET ${base}/d`,
      `POST ${base}`,
      `PATCH ${base}/d`,
      `POST ${base}/d/move`,
      `POST ${base}/d/trash`,
      `POST ${base}/d/restore`,
      `DELETE ${base}/d`,
      `GET ${base}/trash?cursor=c`,
      `GET ${base}/recent`,
      `POST ${base}/d/visits`,
    ]);
    expect(body(calls[3]!)).toEqual({ id: 'new', parentId: 'p', title: 'T' });
    expect(body(calls[4]!)).toEqual({ title: 'T2', version: 3 });
    expect(body(calls[5]!)).toEqual({ parentId: 'p', afterId: 'a', version: 4 });
  });

  it('encodes ids into the path', async () => {
    await documentApi.get('a/b', '../x');
    expect(calls[0]!.url).toBe('/api/v1/workspaces/a%2Fb/documents/..%2Fx');
  });
});

describe('documentErrorMessage', () => {
  it('maps document codes and gives missing and hidden pages the same text', async () => {
    mockFetch(() => problem(404, 'DOCUMENT_NOT_FOUND'));
    const err = await documentApi.get(WS, 'd').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(documentErrorMessage(err)).toBe(
      "This page doesn't exist or you don't have access to it.",
    );
    expect(documentErrorMessage(new ApiError(400, 'DOCUMENT_CYCLE', 'x'))).toContain(
      'inside itself',
    );
    expect(documentErrorMessage(new ApiError(404, 'WORKSPACE_NOT_FOUND', 'x'))).toContain(
      'workspace',
    );
  });
});
