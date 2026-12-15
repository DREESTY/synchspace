import type { Server } from '@hocuspocus/server';
import { Redis } from 'ioredis';
import pg from 'pg';
import type { Logger } from 'pino';
import { type Authorizer, HttpAuthorizer } from './auth/authorizer.js';
import { JwksCache } from './auth/jwks.js';
import type { Config } from './config.js';
import { AccessControl } from './extensions/access-control.js';
import { Presence } from './extensions/presence.js';
import type { Clock } from './extensions/access-control.js';
import { DEV_REVOCATION_KEY_ID } from './extensions/revocation-auth.js';
import { RevocationSubscriber } from './extensions/revocation-subscriber.js';
import { createLogger } from './logger.js';
import { Metrics } from './metrics.js';
import { Persistence } from './persistence/extension.js';
import { DocumentStore } from './persistence/store.js';
import { createCollabServer } from './server.js';

/** Replaceable parts, for tests (fault injection, a stand-in backend). */
export interface CollabDeps {
  logger?: Logger;
  pool?: pg.Pool;
  authorizer?: Authorizer;
  keys?: JwksCache;
  tokenRefreshLeadMs?: number;
  /** Clocks for access control and the revocation subscriber (tests use fakes). */
  clock?: Clock;
  retryInitialMs?: number;
}

export interface CollabApp {
  server: Server;
  access: AccessControl;
  persistence: Persistence;
  subscriber: RevocationSubscriber;
  metrics: Metrics;
  pool: pg.Pool;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** The whole collab service, wired from configuration. index.ts runs it; tests start it too. */
export function createCollabApp(config: Config, deps: CollabDeps = {}): CollabApp {
  const logger = deps.logger ?? createLogger(config);
  const ownsPool = !deps.pool;
  const pool = deps.pool ?? new pg.Pool({ connectionString: config.COLLAB_DATABASE_URL, max: 10 });
  if (ownsPool)
    pool.on('error', (err) => logger.error({ err: err.message }, 'postgres pool error'));

  // Health only; the revocation subscriber has its own connection.
  const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis error'));

  const metrics = new Metrics();
  const keys =
    deps.keys ?? new JwksCache(new URL('/.well-known/jwks.json', config.BACKEND_URL).toString());
  const authorizer =
    deps.authorizer ??
    new HttpAuthorizer(
      config.BACKEND_URL,
      config.COLLAB_SERVICE_TOKEN,
      config.COLLAB_AUTHORIZE_TIMEOUT_MS,
    );

  const access = new AccessControl({
    authorizer,
    keys,
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
    logger,
    metrics,
    maxUpdateBytes: config.COLLAB_MAX_UPDATE_BYTES,
    recheckIntervalMs: config.COLLAB_RECHECK_INTERVAL_MS,
    writeLeaseMs: config.COLLAB_WRITE_LEASE_MS,
    degradedRecheckIntervalMs: config.COLLAB_DEGRADED_RECHECK_INTERVAL_MS,
    // The size limit, checked again just before access control applies a write itself.
    beforeApply: (name, message) => persistence.admit(name, message),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.tokenRefreshLeadMs !== undefined
      ? { tokenRefreshLeadMs: deps.tokenRefreshLeadMs }
      : {}),
  });
  const persistence = new Persistence({
    store: new DocumentStore(pool),
    authorizer,
    logger,
    metrics,
    compactAfterUpdates: config.COLLAB_COMPACT_AFTER_UPDATES,
    compactAfterBytes: config.COLLAB_COMPACT_AFTER_BYTES,
    maxDocumentBytes: config.COLLAB_MAX_DOCUMENT_BYTES,
    ...(deps.retryInitialMs !== undefined ? { retryInitialMs: deps.retryInitialMs } : {}),
  });
  const subscriber = new RevocationSubscriber({
    redisUrl: config.REDIS_URL,
    logger,
    metrics,
    keys: config.revocationVerifyKeys,
    ...(deps.clock ? { clock: deps.clock } : {}),
    onMessage: (m) => access.onRevocationMessage(m),
    onResync: () => void access.recheckAll('fail-open'),
    onLost: () => access.onChannelLost(),
    onUntrusted: () => access.onUntrustedMessage(),
  });
  if (config.revocationVerifyKeys.some((k) => k.id === DEV_REVOCATION_KEY_ID)) {
    logger.warn(
      { keyId: DEV_REVOCATION_KEY_ID },
      'Revocation messages verified with the development key: never use it in production',
    );
  }

  const server = createCollabServer({
    port: config.COLLAB_PORT,
    host: config.COLLAB_HOST,
    logger,
    extensions: [access, new Presence(), persistence],
    debounce: config.COLLAB_PERSIST_DEBOUNCE_MS,
    maxDebounce: config.COLLAB_PERSIST_MAX_DEBOUNCE_MS,
    metrics: () =>
      metrics.snapshot({
        connections: server.hocuspocus.getConnectionsCount(),
        documents: server.hocuspocus.getDocumentsCount(),
      }),
    probes: {
      postgres: async () => {
        await pool.query('select 1');
      },
      redis: async () => {
        if (redis.status === 'wait') await redis.connect();
        await redis.ping();
      },
    },
  });

  return {
    server,
    access,
    persistence,
    subscriber,
    metrics,
    pool,
    async start() {
      subscriber.start();
      access.start();
      await server.listen();
    },
    async stop() {
      // Closing the server stores every open document first (failed stores are retried once).
      await server.destroy();
      access.stop();
      await subscriber.stop();
      redis.disconnect();
      if (ownsPool) await pool.end();
    },
  };
}
