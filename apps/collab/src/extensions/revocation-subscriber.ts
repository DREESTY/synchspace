import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  parseRevocationEvent,
  REVOCATION_CHANNEL,
  type RevocationEvent,
} from './revocation-events.js';

export interface RevocationSubscriberOptions {
  redisUrl: string;
  logger: Logger;
  /** A parsed event, or null for a message that is not a known event (re-check everything). */
  onEvent: (event: RevocationEvent | null) => void;
  /** The subscription was (re)established after a gap: events may have been missed. */
  onResync: () => void;
}

/**
 * Listens on `collab:revocations` with its own Redis connection (a subscribed connection can do
 * nothing else). ioredis reconnects and re-subscribes on its own; every reconnection after the first
 * triggers `onResync`, because events published while disconnected are gone (pub/sub keeps nothing).
 * Redis being down never stops editing: connections are still re-checked periodically.
 */
export class RevocationSubscriber {
  private redis: Redis | undefined;
  private everReady = false;

  constructor(private readonly opts: RevocationSubscriberOptions) {}

  start(): void {
    const redis = new Redis(this.opts.redisUrl, {
      maxRetriesPerRequest: null,
      autoResubscribe: true,
      retryStrategy: (times) => Math.min(times * 200, 2_000),
    });
    this.redis = redis;
    redis.on('error', (err) =>
      this.opts.logger.warn({ err: err.message }, 'revocation subscriber: redis error'),
    );
    redis.on('ready', () => {
      if (this.everReady) {
        this.opts.logger.info('revocation subscriber reconnected: re-checking open rooms');
        this.opts.onResync();
      }
      this.everReady = true;
    });
    redis.on('message', (channel: string, message: string) => {
      if (channel !== REVOCATION_CHANNEL) return;
      const event = parseRevocationEvent(message);
      if (!event)
        this.opts.logger.warn('revocation subscriber: unknown event, re-checking every room');
      this.opts.onEvent(event);
    });
    redis.subscribe(REVOCATION_CHANNEL).catch((err: Error) => {
      this.opts.logger.warn({ err: err.message }, 'revocation subscriber: subscribe failed');
    });
  }

  /** True while subscribed. */
  get connected(): boolean {
    return this.redis?.status === 'ready';
  }

  async stop(): Promise<void> {
    const redis = this.redis;
    this.redis = undefined;
    if (!redis) return;
    // QUIT would wait forever for a connection that never came up (Redis down).
    if (redis.status !== 'ready') {
      redis.disconnect();
      return;
    }
    try {
      await redis.quit();
    } catch {
      redis.disconnect();
    }
  }
}
