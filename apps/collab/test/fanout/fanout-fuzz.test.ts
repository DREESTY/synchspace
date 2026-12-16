import { Hocuspocus } from '@hocuspocus/server';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { validateUpdate } from '../../src/content/validate-update.js';
import { encodeAwareness } from '../../src/fanout/awareness.js';
import {
  channelFor,
  CONTROL_CHANNEL,
  MessageType,
  sealEnvelope,
} from '../../src/fanout/envelope.js';
import { Fanout } from '../../src/fanout/fanout.js';
import { encodeSyncReply, encodeSyncRequest } from '../../src/fanout/payloads.js';
import { Sender } from '../../src/fanout/replay.js';
import { documentContentModel } from '@syncspace/shared/editor';
import { MemoryHub } from '../support/memory-bus.js';
import { keyring, LIMITS, prng, randomBuffer, randomInt, ROOM } from './support.js';

/**
 * Fuzz of the fan-out receive pipeline (M2c, §2.7): random bytes, and messages signed with the
 * deployment key whose payloads are random, truncated, mutated or hostile, go through `handle()`.
 * Nothing may throw, reject unhandled, or leave the document outside the content rules. Seeded:
 * a failure names its seed.
 */

const model = documentContentModel();
const keys = keyring();
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
});
afterAll(() => {
  process.off('unhandledRejection', onUnhandled);
  process.off('uncaughtException', onUnhandled);
});

const TYPES = [
  MessageType.UPDATE,
  MessageType.SYNC_REQUEST,
  MessageType.SYNC_REPLY,
  MessageType.AWARENESS,
  MessageType.AWARENESS_QUERY,
];

/**
 * Updates from a fresh writer that first took the state of everything written so far (`world`):
 * its edits sit on other writers' items, so delivered in random order they arrive before their
 * parents (deferral) as well as after.
 */
let world = new Y.Doc();
function validUpdates(rand: () => number): Uint8Array[] {
  const d = new Y.Doc();
  d.clientID = 1 + randomInt(rand, 1e6);
  if (rand() < 0.7) Y.applyUpdate(d, Y.encodeStateAsUpdate(world));
  d.on('update', (u: Uint8Array) => Y.applyUpdate(world, u));
  const out: Uint8Array[] = [];
  d.on('update', (u: Uint8Array) => out.push(u));
  const frag = d.getXmlFragment('default');
  for (let i = 0; i < 6; i++) {
    const kind = randomInt(rand, 4);
    if (kind === 0 || frag.length === 0) {
      const p = new Y.XmlElement(rand() < 0.1 ? 'script' : 'paragraph');
      p.insert(0, [new Y.XmlText('t' + i)]);
      frag.insert(randomInt(rand, frag.length + 1), [p]);
    } else if (kind === 1) {
      frag.delete(randomInt(rand, frag.length), 1);
    } else {
      const p = frag.get(randomInt(rand, frag.length)) as Y.XmlElement;
      const t = p.get(0);
      if (t instanceof Y.XmlText) t.insert(0, 'x', rand() < 0.1 ? { onclick: 'x' } : {});
    }
  }
  return out;
}

function mutate(rand: () => number, b: Uint8Array): Uint8Array {
  const c = Uint8Array.from(b);
  if (c.length === 0) return c;
  switch (randomInt(rand, 3)) {
    case 0: {
      const at = randomInt(rand, c.length);
      c[at] = c[at]! ^ (1 << randomInt(rand, 8));
      return c;
    }
    case 1:
      return c.subarray(0, randomInt(rand, c.length));
    default:
      return Uint8Array.from([...c, ...randomBuffer(rand, randomInt(rand, 8))]);
  }
}

describe('fan-out receive pipeline fuzz', () => {
  it('never throws, never rejects unhandled, never lets forbidden content in', async () => {
    for (let seed = 1; seed <= 6; seed++) {
      world = new Y.Doc(); // per seed: the generator stays linear
      const rand = prng(seed);
      const hub = new MemoryHub();
      const fanout = new Fanout({
        bus: hub.connect(),
        keyring: keys,
        limits: LIMITS,
        logger: pino({ level: 'silent' }),
        validate: (doc, u) => validateUpdate(doc, u, model),
        ownsClient: () => false,
        ownedClients: () => [],
        maxSkewMs: 30_000,
        initialSyncMs: 50,
        remoteStoreDelayMs: 0,
        remoteLimits: { maxEntriesPerDocument: 32, maxBytesPerSender: 8_192 },
      });
      const hp = new Hocuspocus({ quiet: true, debounce: 0, extensions: [fanout] });
      const conn = await hp.openDirectConnection(ROOM, {});
      const doc = (conn as unknown as { document: Y.Doc }).document;
      const senders = Array.from({ length: 64 }, () => new Sender()); // quarantine takes some out;
      const pool = validUpdates(rand);
      for (let i = 0; i < 1_500; i++) {
        const r = rand();
        let message: Buffer;
        let channel = channelFor(ROOM);
        if (r < 0.1) {
          message = randomBuffer(rand, randomInt(rand, 300));
        } else {
          const type = TYPES[randomInt(rand, TYPES.length)]!;
          const sender = senders[randomInt(rand, senders.length)]!;
          let payload: Uint8Array;
          if (pool.length === 0 || rand() < 0.3) pool.push(...validUpdates(rand));
          const update = pool[randomInt(rand, pool.length)]!;
          switch (type) {
            case MessageType.UPDATE:
              payload = rand() < 0.7 ? update : mutate(rand, update);
              break;
            case MessageType.SYNC_REQUEST:
              payload =
                rand() < 0.5 ? encodeSyncRequest(Y.encodeStateVector(doc)) : randomBuffer(rand, 12);
              break;
            case MessageType.SYNC_REPLY:
              payload = encodeSyncReply(
                rand() < 0.5 ? fanout.sender.id : sender.id,
                rand() < 0.7 ? update : mutate(rand, update),
                rand() < 0.5 ? new Uint8Array(0) : Y.encodeStateVector(new Y.Doc()),
              );
              break;
            case MessageType.AWARENESS:
              payload =
                rand() < 0.5
                  ? encodeAwareness([
                      {
                        clientId: randomInt(rand, 50),
                        clock: randomInt(rand, 5),
                        state: rand() < 0.5 ? null : { user: { id: 'not-a-uuid' } },
                      },
                    ])
                  : randomBuffer(rand, randomInt(rand, 40));
              break;
            default:
              payload = new Uint8Array(0);
          }
          try {
            message = sealEnvelope(
              {
                type,
                senderId: sender.id,
                seq: rand() < 0.9 ? sender.next() : 1,
                sentAt: Date.now() + (rand() < 0.05 ? 120_000 : 0),
                room: ROOM,
                payload,
              },
              keys.active,
              channel,
              LIMITS,
            );
          } catch {
            continue; // over a size limit: the sealer refuses, as for a real sender
          }
          if (rand() < 0.05) message = Buffer.from(mutate(rand, message));
          if (rand() < 0.02) channel = CONTROL_CHANNEL;
        }
        expect(() => fanout.handle(channel, message), `seed ${seed}, message ${i}`).not.toThrow();
        if (i % 50 === 0) await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setTimeout(r, 20));
      // Whatever got in passed the content rules: the whole state still does.
      // (`held` is allowed: Yjs may hold structs whose earlier clocks never came.)
      expect(
        validateUpdate(new Y.Doc(), Y.encodeStateAsUpdate(doc), model).ok,
        `seed ${seed}`,
      ).toBe(true);
      expect(fanout.metrics.rejected['internal-error'], `seed ${seed}`).toBeUndefined();
      // The run reached every stage: applied, deferred, refused for content, refused earlier.
      const m = fanout.metrics;
      expect(
        [m.applied, m.deferred, m.invalidContent, m.rejected['malformed'] ?? 0],
        `seed ${seed}`,
      ).not.toContain(0);
      console.log(
        `fuzz seed ${seed}: applied ${m.applied}, deferred ${m.deferred}, invalid ${m.invalidContent}, rejected ${JSON.stringify(m.rejected)}`,
      );
      await conn.disconnect();
      await fanout.stop();
    }
    expect(unhandled).toEqual([]);
    // ≈ 60 s plain and about twice that under the coverage gate's instrumentation: the limit
    // leaves room for slower machines (CI) without changing what runs.
  }, 300_000);
});
