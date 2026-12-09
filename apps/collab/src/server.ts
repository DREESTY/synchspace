import { Server } from '@hocuspocus/server';
import type { Logger } from 'pino';
import { checkHealth, type HealthProbe } from './health.js';

export interface CollabServerOptions {
  port: number;
  host: string;
  logger: Logger;
  probes: Record<string, HealthProbe>;
}

/**
 * Phase 1 collab server: Hocuspocus with an HTTP `/health` route.
 * Authentication (onAuthenticate) and persistence extensions arrive in Phase 5.
 */
export function createCollabServer({ port, host, logger, probes }: CollabServerOptions): Server {
  return new Server({
    name: 'syncspace-collab',
    port,
    address: host,
    quiet: true,
    stopOnSignals: false,
    async onRequest({ request, response }) {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (path !== '/health') return;
      const health = await checkHealth(probes);
      response.writeHead(health.status === 'UP' ? 200 : 503, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(health));
      // Rejecting with no error tells Hocuspocus the request was handled.
      return Promise.reject();
    },
    async onListen({ port: boundPort }) {
      logger.info({ port: boundPort }, 'collab server listening');
    },
  });
}
