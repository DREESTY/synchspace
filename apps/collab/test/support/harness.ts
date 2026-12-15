import pg from 'pg';
import { pino } from 'pino';
import { createCollabApp, type CollabApp, type CollabDeps } from '../../src/app.js';
import { HttpAuthorizer } from '../../src/auth/authorizer.js';
import { JwksCache } from '../../src/auth/jwks.js';
import { loadConfig } from '../../src/config.js';
import { loadFanoutConfig } from '../../src/fanout/config.js';
import { roomName } from '../../src/rooms.js';
import { COLLAB_URL, REDIS_URL } from './db.js';
import { AUDIENCE, ISSUER, SERVICE_TOKEN, type FakeBackend } from './fake-backend.js';

export interface Started {
  app: CollabApp;
  url: string;
  room: (workspaceId: string, documentId: string) => string;
  stop: () => Promise<void>;
}

/**
 * Starts the real collab app (all extensions, real Postgres as syncspace_collab, real Redis) on a
 * random port, against the stand-in backend. `env` overrides configuration; `deps` swaps parts
 * (a fault-injecting pool).
 */
export async function startCollab(
  backend: FakeBackend,
  env: Record<string, string> = {},
  deps: CollabDeps = {},
): Promise<Started> {
  const config = loadConfig({
    NODE_ENV: 'test',
    COLLAB_PORT: '0',
    COLLAB_HOST: '127.0.0.1',
    COLLAB_DATABASE_URL: COLLAB_URL,
    REDIS_URL,
    BACKEND_URL: backend.url,
    COLLAB_SERVICE_TOKEN: SERVICE_TOKEN,
    JWT_ISSUER: ISSUER,
    JWT_AUDIENCE: AUDIENCE,
    COLLAB_PERSIST_DEBOUNCE_MS: '50',
    COLLAB_PERSIST_MAX_DEBOUNCE_MS: '200',
    COLLAB_RECHECK_INTERVAL_MS: '0',
    COLLAB_DEGRADED_RECHECK_INTERVAL_MS: '0',
    LOG_LEVEL: process.env.COLLAB_TEST_LOG_LEVEL ?? 'silent',
    ...env,
  });
  const fanout = loadFanoutConfig({ ...env }, config);
  const logger = pino({ level: config.LOG_LEVEL });
  const app = createCollabApp(config, {
    logger,
    keys: new JwksCache(`${backend.url}/.well-known/jwks.json`, { minRefreshMs: 0 }),
    authorizer: new HttpAuthorizer(backend.url, SERVICE_TOKEN, 2_000),
    fanout,
    ...deps,
  });
  await app.start();
  const url = `ws://127.0.0.1:${app.server.address.port}`;
  return { app, url, room: roomName, stop: () => app.stop() };
}

/**
 * A pool that can be made to fail, the way a lost database looks to the server: every query
 * rejects while `failing`, or only statements matching `failWhen`. `holdCommit` keeps COMMIT
 * waiting (to show the acknowledgement waits for it).
 */
export class FaultyPool extends pg.Pool {
  failing = false;
  failWhen: RegExp | undefined;
  holdCommit: Promise<void> | undefined;
  statements: string[] = [];

  constructor() {
    super({ connectionString: COLLAB_URL, max: 6 });
  }

  private readonly patched = new WeakSet<pg.PoolClient>();

  // pg calls connect() with a callback internally (pool.query); both forms are supported.
  override connect(): Promise<pg.PoolClient>;
  override connect(
    callback: (err: Error | undefined, client?: pg.PoolClient, done?: () => void) => void,
  ): void;
  override connect(
    callback?: (err: Error | undefined, client?: pg.PoolClient, done?: () => void) => void,
  ): Promise<pg.PoolClient> | void {
    const p = this.connectFaulty();
    if (!callback) return p;
    p.then(
      (c) => callback(undefined, c, () => c.release()),
      (e: Error) => callback(e),
    );
  }

  private async connectFaulty(): Promise<pg.PoolClient> {
    if (this.failing) throw new Error('connect ECONNREFUSED (injected)');
    const client = await super.connect();
    if (!this.patched.has(client)) {
      this.patched.add(client);
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).query = (...args: unknown[]) => {
        const callback =
          typeof args[args.length - 1] === 'function'
            ? (args.pop() as (err: Error | undefined, res?: unknown) => void)
            : undefined;
        const run = async () => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          this.statements.push(sql);
          if (this.failing && !/^ROLLBACK/.test(sql))
            throw new Error('Connection terminated unexpectedly (injected)');
          if (this.failWhen?.test(sql)) throw new Error(`injected failure: ${sql.slice(0, 40)}`);
          if (sql === 'COMMIT' && this.holdCommit) await this.holdCommit;
          return query(...args);
        };
        if (!callback) return run();
        run().then(
          (res) => callback(undefined, res),
          (err: Error) => callback(err),
        );
      };
    }
    return client;
  }
}
