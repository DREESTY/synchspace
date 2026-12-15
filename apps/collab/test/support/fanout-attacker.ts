import { Redis } from 'ioredis';
import {
  channelFor,
  type Limits,
  type MessageType,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { DEV_FANOUT_SECRET, Keyring } from '../../src/fanout/keys.js';
import { Sender } from '../../src/fanout/replay.js';
import { REDIS_URL } from './db.js';

/**
 * A fan-out publisher outside any collab instance: with the deployment's key it stands for a
 * compromised key holder; with another key, for anyone else who can reach Redis.
 */
export class FanoutPublisher {
  readonly sender = new Sender();
  private readonly redis = new Redis(REDIS_URL, { lazyConnect: true });

  constructor(
    readonly keyring: Keyring = Keyring.of(Buffer.from(DEV_FANOUT_SECRET, 'base64')),
    readonly limits: Limits = { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 },
  ) {}

  seal(type: MessageType, room: string, payload: Uint8Array, sentAt = Date.now()): Buffer {
    return sealEnvelope(
      { type, senderId: this.sender.id, seq: this.sender.next(), sentAt, room, payload },
      this.keyring.active,
      channelFor(room),
      this.limits,
    );
  }

  async publish(room: string, message: Buffer): Promise<void> {
    if (this.redis.status === 'wait') await this.redis.connect();
    await this.redis.publish(channelFor(room), message);
  }

  async send(type: MessageType, room: string, payload: Uint8Array): Promise<Buffer> {
    const m = this.seal(type, room, payload);
    await this.publish(room, m);
    return m;
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }
}
