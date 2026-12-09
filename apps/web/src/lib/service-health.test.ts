import { describe, expect, it } from 'vitest';
import { fetchServiceStatus } from './service-health';

const respond = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('fetchServiceStatus', () => {
  it('returns UP with checks for a healthy service', async () => {
    const s = await fetchServiceStatus(
      'collab',
      'http://x/health',
      respond(200, { service: 'collab', status: 'UP', time: 't', checks: { redis: 'UP' } }),
    );
    expect(s).toEqual({
      name: 'collab',
      url: 'http://x/health',
      status: 'UP',
      checks: { redis: 'UP' },
    });
  });

  it('returns DOWN for a 503 response', async () => {
    const s = await fetchServiceStatus(
      'backend',
      'u',
      respond(503, { service: 'backend', status: 'DOWN', time: 't' }),
    );
    expect(s.status).toBe('DOWN');
  });

  it('returns UNREACHABLE when the request fails', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect((await fetchServiceStatus('backend', 'u', failing)).status).toBe('UNREACHABLE');
  });
});
