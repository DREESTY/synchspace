import { afterEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Server } from '@hocuspocus/server';
import { checkHealth } from '../src/health.js';
import { createCollabServer } from '../src/server.js';

describe('checkHealth', () => {
  it('reports UP when every probe succeeds', async () => {
    const h = await checkHealth({ a: async () => {}, b: async () => {} });
    expect(h).toMatchObject({ service: 'collab', status: 'UP', checks: { a: 'UP', b: 'UP' } });
  });

  it('reports DOWN when any probe fails', async () => {
    const h = await checkHealth({
      ok: async () => {},
      bad: async () => {
        throw new Error('nope');
      },
    });
    expect(h.status).toBe('DOWN');
    expect(h.checks).toEqual({ ok: 'UP', bad: 'DOWN' });
  });
});

describe('collab HTTP server', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await server?.destroy();
    server = undefined;
  });

  async function start(probeOk: boolean): Promise<string> {
    server = createCollabServer({
      port: 0,
      host: '127.0.0.1',
      logger: pino({ level: 'silent' }),
      probes: {
        postgres: async () => {
          if (!probeOk) throw new Error('down');
        },
      },
    });
    await server.listen();
    return `http://127.0.0.1:${server.address.port}`;
  }

  it('GET /health returns 200 with UP when dependencies are up', async () => {
    const base = await start(true);
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ service: 'collab', status: 'UP' });
  });

  it('GET /health returns 503 when a dependency is down', async () => {
    const base = await start(false);
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 'DOWN', checks: { postgres: 'DOWN' } });
  });
});
