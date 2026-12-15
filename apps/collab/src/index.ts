import { createCollabApp } from './app.js';
import { loadConfig } from './config.js';
import { loadFanoutConfig } from './fanout/config.js';
import { createLogger } from './logger.js';

const config = loadConfig();
// Fails fast (before listening) on a bad fan-out setting; its errors never quote a secret.
const fanout = loadFanoutConfig(process.env, config);
const logger = createLogger(config);
const app = createCollabApp(config, { logger, fanout });

await app.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  await app.stop();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
