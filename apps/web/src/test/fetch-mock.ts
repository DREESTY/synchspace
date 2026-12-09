import { vi } from 'vitest';

export interface MockCall {
  url: string;
  init: RequestInit;
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

export function json(
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': body === undefined ? 'text/plain' : 'application/json', ...headers },
  });
}

export function problem(
  status: number,
  code: string,
  detail = code,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return json(
    status,
    { status, code, detail, ...extra },
    { 'Content-Type': 'application/problem+json', ...headers },
  );
}

/** Replaces global fetch; returns the list of calls for assertions. */
export function mockFetch(handler: Handler): MockCall[] {
  const calls: MockCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
  return calls;
}

export function header(call: MockCall, name: string): string | undefined {
  const h = call.init.headers as Record<string, string> | undefined;
  return h?.[name];
}
