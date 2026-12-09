import { Redis } from 'ioredis';
import pg from 'pg';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createCollabServer } from './server.js';

const config = loadConfig();
const logger = createLogger(config);

const db = new pg.Pool({ connectionString: config.COLLAB_DATABASE_URL, max: 5 });
db.on('error', (err) => logger.error({ err }, 'postgres pool error'));

const redis = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
redis.on('error', (err) => logger.warn({ err: err.message }, 'redis error'));

const server = createCollabServer({
  port: config.COLLAB_PORT,
  host: config.COLLAB_HOST,
  logger,
  probes: {
    postgres: async () => {
      await db.query('select 1');
    },
    redis: async () => {
      if (redis.status === 'wait') await redis.connect();
      await redis.ping();
    },
  },
});

await server.listen();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  await server.destroy();
  await Promise.allSettled([db.end(), redis.quit()]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
