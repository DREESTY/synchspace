import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { RedisBus } from '../../src/fanout/bus.js';
import { REDIS_URL } from '../support/db.js';
import { RedisProxy } from '../support/redis-proxy.js';

/**
 * The Redis adapter of the fan-out (M2c), against a real Redis (CI runs one beside this job) and,
 * for outages, through a TCP proxy that can cut every connection. Nothing is queued while Redis is
 * down: commands fail at once, so a client's path never waits on it (§2.8).
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function bus(url = REDIS_URL, errors?: Error[]): RedisBus {
  const b = new RedisBus(errors ? { url, onError: (e) => errors.push(e) } : { url });
  cleanups.push(() => b.close());
  return b;
}

async function proxy(): Promise<RedisProxy> {
  const p = new RedisProxy(new URL(REDIS_URL).hostname, Number(new URL(REDIS_URL).port || 6379));
  await p.start();
  cleanups.push(() => p.stop());
  return p;
}

async function until(check: () => boolean, what: string, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const channel = () => `syncspace:collab:fanout:v1:test-${randomUUID()}`;

describe('RedisBus', () => {
  it('publishes and receives binary messages on subscribed channels only', async () => {
    const a = bus();
    const b = bus();
    const got: [string, Buffer][] = [];
    b.onMessage((ch, m) => got.push([ch, m]));
    const ch = channel();
    const other = channel();
    await b.subscribe(ch); // right after start: waits for the first connection
    await a.publish(other, Buffer.of(9));
    const payload = Buffer.from([0, 255, 1, 128, 0]);
    await a.publish(ch, payload);
    await until(() => got.length === 1, 'delivered');
    expect(got[0]![0]).toBe(ch);
    expect(got[0]![1].equals(payload)).toBe(true);
    expect(await a.subscribers(ch)).toBe(1);
    expect(a.up && b.up).toBe(true);
    await b.unsubscribe(ch);
    expect(await a.subscribers(ch)).toBe(0);
    // Closing is not a loss: no onLost.
    let lost = 0;
    b.onLost(() => lost++);
    await b.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(lost).toBe(0);
    expect(b.up).toBe(false);
  });

  it('an outage: lost is reported, commands fail at once, and ready comes back', async () => {
    const p = await proxy();
    const b = bus(p.url);
    let lost = 0;
    let ready = 0;
    b.onLost(() => lost++);
    b.onReady(() => ready++);
    const ch = channel();
    await b.subscribe(ch);
    await until(() => b.up, 'up');
    const readyBefore = ready;
    p.cut();
    await until(() => lost === 1, 'lost reported');
    expect(b.up).toBe(false);
    // Both connections have seen the cut (under load the publisher's close can come later; a
    // command sent before that waits for the 2 s command timeout instead of failing at once).
    const pub = (b as unknown as { pub: { status: string } }).pub;
    await until(() => pub.status !== 'ready', 'publisher saw the cut');
    const started = Date.now();
    await expect(b.publish(ch, Buffer.of(1))).rejects.toThrow();
    await expect(b.subscribe(ch)).rejects.toThrow();
    await b.unsubscribe(ch); // the subscription went with the connection: nothing to do
    expect(Date.now() - started).toBeLessThan(1_000); // no waiting while down
    p.restore();
    // Reconnect backoff is at most 2 s (several attempts were refused while cut).
    await until(() => ready > readyBefore && b.up, 'back up', 20_000);
    // Not re-subscribed by itself (the fan-out does it and catches up, M2d).
    const a = bus();
    expect(await a.subscribers(ch)).toBe(0);
  }, 40_000);

  it('ready only once the publisher is up too, when the subscriber comes back first (M6)', async () => {
    const p = await proxy();
    // The subscriber retries every 50 ms, the publisher every 1.5 s.
    const b = new RedisBus({ url: p.url, retryDelayMs: (_t, c) => (c === 'sub' ? 50 : 1_500) });
    cleanups.push(() => b.close());
    const upWhenReady: boolean[] = [];
    b.onReady(() => upWhenReady.push(b.up));
    await b.subscribe(channel());
    await until(() => b.up, 'up');
    const before = upWhenReady.length;
    p.cut();
    const pub = (b as unknown as { pub: { status: string } }).pub;
    const sub = (b as unknown as { sub: { status: string } }).sub;
    await until(() => pub.status !== 'ready' && sub.status !== 'ready', 'both saw the cut');
    await new Promise((r) => setTimeout(r, 200));
    p.restore();
    await until(() => sub.status === 'ready', 'the subscriber back first');
    expect(pub.status).not.toBe('ready');
    expect(upWhenReady.length).toBe(before); // not yet
    await until(() => upWhenReady.length > before, 'ready', 5_000);
    expect(upWhenReady.slice(before)).toEqual([true]); // once, with both up
  }, 20_000);

  it('reconnect(): both connections renewed (lost, then ready), usable again; a no-op once closed', async () => {
    const b = bus();
    let lost = 0;
    let ready = 0;
    b.onLost(() => lost++);
    b.onReady(() => ready++);
    const ch = channel();
    await b.subscribe(ch);
    await until(() => b.up, 'up');
    const readyBefore = ready;
    b.reconnect();
    await until(() => lost === 1, 'lost reported');
    await until(() => ready > readyBefore && b.up, 'ready again');
    const got: Buffer[] = [];
    b.onMessage((_c, m) => got.push(m));
    await b.subscribe(ch);
    await b.publish(ch, Buffer.of(7)); // the publisher is usable too
    await until(() => got.length === 1, 'delivered after reconnecting');
    await b.close();
    b.reconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect(lost).toBe(1);
    expect(b.up).toBe(false);
  });

  it('a blackholed connection: publishes fail within the 2 s command timeout', async () => {
    const p = await proxy();
    const b = bus(p.url);
    const ch = channel();
    await b.subscribe(ch);
    await until(() => b.up, 'up');
    p.blackhole();
    const started = Date.now();
    await expect(b.publish(ch, Buffer.of(1))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('connection errors go to the handler, or nowhere (never thrown)', async () => {
    const errors: Error[] = [];
    const withHandler = bus('redis://127.0.0.1:1', errors); // nothing listens on port 1
    const without = bus('redis://127.0.0.1:1');
    await until(() => errors.length > 0, 'error reported');
    expect(errors[0]!.message).toMatch(/ECONNREFUSED|connect/);
    await expect(without.subscribers(channel())).rejects.toThrow();
    expect(withHandler.up).toBe(false);
  }, 10_000);

  it('Redis unreachable at start: the first command waits at most 2 s, then fails', async () => {
    const p = await proxy();
    p.cut();
    const b = bus(p.url); // no error handler: errors are dropped, never thrown
    let lost = 0;
    b.onLost(() => lost++);
    const started = Date.now();
    await expect(b.publish(channel(), Buffer.of(1))).rejects.toThrow();
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(1_900);
    expect(waited).toBeLessThan(4_000);
    expect(lost).toBe(0); // never up, so never lost
    expect(b.up).toBe(false);
  }, 10_000);
});
