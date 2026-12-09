import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { middleware } from './middleware';

function forwardedHeaders(res: Response): Record<string, string | null> {
  // NextResponse.next({ request: { headers } }) encodes overridden request headers.
  const list = res.headers.get('x-middleware-override-headers')?.split(',') ?? [];
  return Object.fromEntries(list.map((h) => [h, res.headers.get(`x-middleware-request-${h}`)]));
}

describe('api middleware', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('drops client-supplied forwarding headers and keeps the rest', () => {
    const req = new NextRequest('http://localhost:3000/api/v1/auth/login', {
      headers: {
        'X-Forwarded-For': '6.6.6.6',
        'X-Real-IP': '6.6.6.6',
        Forwarded: 'for=6.6.6.6',
        'X-CSRF-Token': 'abc',
      },
    });
    const fwd = forwardedHeaders(middleware(req));
    expect(fwd).not.toHaveProperty('x-forwarded-for');
    expect(fwd).not.toHaveProperty('x-real-ip');
    expect(fwd).not.toHaveProperty('forwarded');
    expect(fwd['x-csrf-token']).toBe('abc');
  });

  it('can trust an upstream load balancer when configured', () => {
    vi.stubEnv('TRUST_UPSTREAM_FORWARDED_FOR', 'true');
    const res = middleware(
      new NextRequest('http://localhost:3000/api/v1/health', {
        headers: { 'X-Forwarded-For': '1.2.3.4' },
      }),
    );
    expect(res.headers.get('x-middleware-override-headers')).toBeNull();
  });
});
