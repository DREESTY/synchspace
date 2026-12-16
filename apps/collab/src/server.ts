import { type Extension, Server } from '@hocuspocus/server';
import type { Logger } from 'pino';
import { checkHealth, type HealthProbe } from './health.js';

export interface CollabServerOptions {
  port: number;
  host: string;
  logger: Logger;
  probes: Record<string, HealthProbe>;
  /** Access control, persistence: see app.ts. */
  extensions?: Extension[];
  /** Persist after this many ms of quiet, and at least every `maxDebounce` ms. */
  debounce?: number;
  maxDebounce?: number;
  /** Counters served at GET /metrics (ids and counts only). */
  metrics?: () => Record<string, unknown>;
  /**
   * More `/health` fields that never change its status (the fan-out's degraded states, D6:
   * load balancers must not take an instance out for them).
   */
  extraHealth?: (() => Record<string, unknown>) | undefined;
}

function json(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

/**
 * Hocuspocus with two HTTP routes, `/health` and `/metrics`; everything else is the WebSocket
 * protocol, with the extensions doing authorization and persistence.
 */
export function createCollabServer({
  port,
  host,
  logger,
  probes,
  extensions = [],
  debounce,
  maxDebounce,
  metrics,
  extraHealth,
}: CollabServerOptions): Server {
  return new Server({
    name: 'syncspace-collab',
    port,
    address: host,
    quiet: true,
    stopOnSignals: false,
    extensions,
    ...(debounce !== undefined ? { debounce } : {}),
    ...(maxDebounce !== undefined ? { maxDebounce } : {}),
    async onRequest({ request, response }) {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (path === '/health') {
        const health = await checkHealth(probes);
        json(response, health.status === 'UP' ? 200 : 503, { ...health, ...extraHealth?.() });
      } else if (path === '/metrics' && metrics) {
        json(response, 200, metrics());
      } else {
        return;
      }
      // Rejecting with no error tells Hocuspocus the request was handled.
      return Promise.reject();
    },
    async onListen({ port: boundPort }) {
      logger.info({ port: boundPort }, 'collab server listening');
    },
  });
}
