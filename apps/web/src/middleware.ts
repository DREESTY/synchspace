import { NextResponse, type NextRequest } from 'next/server';

/**
 * Forwarding headers sent by the browser must never reach the backend: the backend trusts this
 * proxy's X-Forwarded-For chain for client IPs (rate limiting, audit), so a client-supplied
 * value would let anyone pick their own IP. With the header removed, the /api rewrite proxy
 * records only the real peer address.
 *
 * Deployments behind a load balancer that *overwrites* X-Forwarded-For with the client
 * address set TRUST_UPSTREAM_FORWARDED_FOR=true (see docs/ARCHITECTURE.md).
 */
const FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'x-forwarded-host',
  'x-forwarded-proto',
];

export function middleware(request: NextRequest) {
  if (process.env.TRUST_UPSTREAM_FORWARDED_FOR === 'true') return NextResponse.next();
  const headers = new Headers(request.headers);
  for (const h of FORWARDING_HEADERS) headers.delete(h);
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: '/api/:path*' };
