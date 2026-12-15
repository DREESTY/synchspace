import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { REVOCATION_CHANNEL } from '../../src/extensions/revocation-events.js';
import { DocumentStore } from '../../src/persistence/store.js';
import { sleep, TestClient, waitFor, contentString } from '../support/client.js';
import { admin, COLLAB_URL, fixture, newId, REDIS_URL, type Fixture } from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';
import { RedisProxy } from '../support/redis-proxy.js';
import { keyFromLabel, TestRevocationPublisher } from '../support/revocation-signing.js';

/**
 * The revocation channel failing while people edit: Redis down, Redis half-open, the backend
 * failing to publish. Deterministic: the test publishes the heartbeats itself (as the backend's
 * RevocationHeartbeat does every second) and breaks the channel through a proxy at chosen moments.
 * Every message is signed and numbered as the backend does it (Phase 5 M2r).
 * The guarantee under test: when events can't be trusted, no write is applied, stored or
 * acknowledged unless the backend confirmed access at most one write lease (here 600 ms) earlier;
 * and nobody who only reads is disconnected for it.
 */
const LEASE = 600;
const BEAT = 150;

const backend = new FakeBackend();
const pub = new Redis(REDIS_URL);
let proxy: RedisProxy;
let running: Started[] = [];
let clients: TestClient[] = [];
let beating: NodeJS.Timeout | undefined;
/** The backend's side of the channel: signs, numbers, counts failures. */
const rev = new TestRevocationPublisher(pub);

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await admin.end();
  pub.disconnect();
});
beforeEach(async () => {
  proxy = new RedisProxy();
  await proxy.start();
  rev.restart();
});
afterEach(async () => {
  stopHeartbeats();
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  await proxy.stop();
  clients = [];
  running = [];
  backend.down = false;
  backend.calls.length = 0;
});

function heartbeat(): Promise<number> {
  return rev.heartbeat();
}

function startHeartbeats(): void {
  beating = setInterval(() => void heartbeat(), BEAT);
}

function stopHeartbeats(): void {
  clearInterval(beating);
  beating = undefined;
}

async function start(env: Record<string, string> = {}): Promise<Started> {
  const s = await startCollab(backend, {
    REDIS_URL: proxy.url,
    COLLAB_WRITE_LEASE_MS: String(LEASE),
    ...env,
  });
  running.push(s);
  return s;
}

/** Starts the server with heartbeats flowing and waits until it trusts the channel. */
async function startTrusted(env: Record<string, string> = {}): Promise<Started> {
  const s = await start(env);
  startHeartbeats();
  await waitFor(
    () => s.app.access.channelTrusted() && s.app.metrics.heartbeats >= 2,
    5_000,
    'trust',
  );
  return s;
}

async function join(s: Started, f: Fixture, access: 'VIEW' | 'EDIT' = 'EDIT'): Promise<TestClient> {
  const userId = newId();
  backend.document(f.workspaceId, f.documentId);
  backend.setAccess(userId, f.documentId, access);
  const c = await TestClient.open(
    s.url,
    s.room(f.workspaceId, f.documentId),
    backend.token(userId),
  );
  clients.push(c);
  expect(c.state).toBe('authenticated');
  return c;
}

function userOf(c: TestClient): string {
  return JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString()).sub as string;
}

function serverText(s: Started, f: Fixture): string {
  const d = s.app.server.hocuspocus.documents.get(s.room(f.workspaceId, f.documentId));
  return d ? contentString(d) : '';
}

async function storedText(documentId: string): Promise<string> {
  const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 1 });
  try {
    const stored = await new DocumentStore(pool).load(documentId);
    const doc = new Y.Doc();
    for (const u of stored.updates) Y.applyUpdate(doc, u);
    return contentString(doc);
  } finally {
    await pool.end();
  }
}

/** Whether any `persisted` acknowledgement this client received covers the update. */
function everAcknowledged(c: TestClient, update: Uint8Array): boolean {
  return c.stateless
    .filter((m) => m.type === 'persisted')
    .some((m) =>
      Y.snapshotContainsUpdate(Y.decodeSnapshot(Buffer.from(String(m.snapshot), 'base64')), update),
    );
}

function rechecks(): number {
  return backend.calls.filter((c) => c.purpose === 'RECHECK').length;
}

describe('revocation channel outages', () => {
  it('needs no backend call per write while heartbeats prove the channel works', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const a = await join(s, f);
    await sleep(LEASE); // past the lease of the connect check: heartbeats carry it from here
    const before = rechecks();
    for (let i = 0; i < 15; i++) {
      a.type(`${i} `, a.text().length);
      await sleep(100);
    }
    await a.waitPersisted();
    expect(rechecks()).toBe(before);
    expect(s.app.metrics.leaseChecks).toBe(0);
  });

  it('half-open Redis: a revoked editor cannot write once the lease runs out, and nothing of theirs is acknowledged', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const owner = await join(s, f);
    const mallory = await join(s, f);
    mallory.type('before ');
    await owner.waitText('before ');
    await mallory.waitPersisted();
    // Past the lease of mallory's connect check: from here only heartbeats vouch for her access.
    // (A write within one lease of a successful check is accepted: that is the documented bound.)
    await sleep(LEASE + 100);

    // The connection stays open but delivers nothing: the client still thinks it is subscribed.
    proxy.blackhole();
    backend.setAccess(userOf(mallory), f.documentId, null);
    expect(
      await rev.publish({
        scope: 'GRANT',
        workspaceId: f.workspaceId,
        documentId: f.documentId,
        userId: userOf(mallory),
      }),
    ).toBe(1); // published, received by nobody useful: lost in the half-open connection

    await waitFor(() => !s.app.access.channelTrusted(), 3_000, 'distrust');
    expect(s.app.subscriber.connected).toBe(true); // Redis itself never noticed
    mallory.type('AFTER ', 7);
    const attempted = mallory.unacked.at(-1)!;
    expect(await mallory.waitClosed(3_000)).toBe('access-revoked');
    await sleep(300);
    expect(serverText(s, f)).toBe('before ');

    // The owner keeps editing and being acknowledged, without disconnecting.
    owner.type('owner ', 7);
    await owner.waitPersisted();
    expect(owner.state).toBe('authenticated');
    expect(await storedText(f.documentId)).toBe('before owner ');
    expect(everAcknowledged(owner, attempted)).toBe(false);
    expect(everAcknowledged(mallory, attempted)).toBe(false);
  });

  it('Redis down: authorized editors keep writing with about one check per lease, and readers are not touched', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const writer = await join(s, f);
    const reader = await join(s, f, 'VIEW');
    proxy.cut();
    stopHeartbeats();
    await waitFor(() => !s.app.access.channelTrusted(), 3_000, 'distrust');
    expect(s.app.subscriber.connected).toBe(false);

    const before = rechecks();
    const started = Date.now();
    let typed = '';
    for (let i = 0; i < 20; i++) {
      writer.type(`${i};`, typed.length);
      typed += `${i};`;
      await sleep(100);
    }
    await writer.waitPersisted();
    const elapsed = Date.now() - started;
    const calls = rechecks() - before;
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(Math.ceil(elapsed / LEASE) + 1);
    // Only the writer was checked; the reader caused no call and stayed connected.
    expect(backend.calls.slice(-calls).every((c) => c.userId === userOf(writer))).toBe(true);
    expect([writer.state, reader.state]).toEqual(['authenticated', 'authenticated']);
    await reader.waitText(typed);
    expect(await storedText(f.documentId)).toBe(typed);
  });

  it('Redis and the backend down: a write fails closed without being lost, and readers stay', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const writer = await join(s, f);
    const reader = await join(s, f, 'VIEW');
    writer.type('saved ');
    await writer.waitPersisted();
    proxy.cut();
    stopHeartbeats();
    await waitFor(() => !s.app.access.channelTrusted(), 3_000, 'distrust');
    await sleep(LEASE);
    backend.down = true;

    writer.type('kept ', 6);
    expect(await writer.waitClosed(5_000)).toBe('unavailable');
    expect(serverText(s, f)).toBe('saved ');
    expect(writer.persistedAll()).toBe(false); // never acknowledged, still held by the client
    expect(reader.state).toBe('authenticated');

    // Back: the client reconnects and its edit is stored and acknowledged then.
    backend.down = false;
    const again = new TestClient(writer.url, writer.name, writer.token, writer.doc, writer.unacked);
    clients.push(again);
    await again.connect();
    await again.waitPersisted();
    expect(await storedText(f.documentId)).toBe('saved kept ');
  });

  it('a revocation the backend failed to publish is caught at the next heartbeat (failure count)', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const writer = await join(s, f);
    const reader = await join(s, f, 'VIEW');
    const bystander = await join(s, f);
    backend.setAccess(userOf(writer), f.documentId, null);
    backend.setAccess(userOf(reader), f.documentId, null);
    // No event: the backend's publish failed. Its next heartbeat says so (the number it would
    // have used is skipped too, as the real backend does: either alone is enough, see below).
    rev.lose();
    expect(await writer.waitClosed(2_000)).toBe('access-revoked');
    expect(await reader.waitClosed(2_000)).toBe('access-revoked');
    expect(bystander.state).toBe('authenticated');
    expect(s.app.metrics.channelGaps).toBeGreaterThanOrEqual(2); // first heartbeat + this one
  });

  it('a backend restart (new instance) is treated as a gap too', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const reader = await join(s, f, 'VIEW');
    backend.setAccess(userOf(reader), f.documentId, null);
    rev.restart();
    expect(await reader.waitClosed(2_000)).toBe('access-revoked');
  });

  it('a changed failure count alone (no hole) is a gap', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const reader = await join(s, f, 'VIEW');
    backend.setAccess(userOf(reader), f.documentId, null);
    rev.failures++;
    expect(await reader.waitClosed(2_000)).toBe('access-revoked');
    expect(s.app.metrics.channelGaps).toBeGreaterThanOrEqual(2);
  });

  it('a message lost in transit (a hole in the numbers) is caught at the next message (R7)', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const reader = await join(s, f, 'VIEW');
    const bystander = await join(s, f, 'VIEW');
    backend.setAccess(userOf(reader), f.documentId, null);
    rev.seq++; // the GRANT event went missing between the backend and this server
    expect(await reader.waitClosed(2_000)).toBe('access-revoked');
    expect(bystander.state).toBe('authenticated');
  });

  it('forged and replayed heartbeats cannot keep a revoked editor writing once real ones stop (R2, R3)', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const mallory = await join(s, f);
    mallory.type('before ');
    await mallory.waitPersisted();
    await sleep(LEASE + 100);
    // The backend's heartbeats stop reaching us; someone with access to Redis publishes forged
    // ones (unsigned, other key) and replays captured real ones, as often as the real ones came.
    stopHeartbeats();
    const captured = rev.sent.slice(-3);
    const attacker = new TestRevocationPublisher(pub);
    attacker.instance = rev.instance;
    attacker.seq = rev.seq;
    attacker.key = keyFromLabel('syncspace/test/attacker-key');
    const forging = setInterval(() => {
      void pub.publish(
        REVOCATION_CHANNEL,
        JSON.stringify({ scope: 'HEARTBEAT', instance: rev.instance, failures: 0 }),
      );
      void attacker.heartbeat();
      for (const m of captured) void attacker.raw(m);
    }, BEAT);
    try {
      backend.setAccess(userOf(mallory), f.documentId, null); // revoked; the event is lost
      await waitFor(() => !s.app.access.channelTrusted(), LEASE + 500, 'distrust');
      const heartbeats = s.app.metrics.heartbeats;
      const calls = rechecks();
      mallory.type('AFTER ', 7);
      const attempted = mallory.unacked.at(-1)!;
      expect(await mallory.waitClosed(3_000)).toBe('access-revoked');
      expect(rechecks()).toBeGreaterThan(calls); // refused only after asking the backend
      expect(s.app.metrics.heartbeats).toBe(heartbeats); // no forged one ever counted
      expect(s.app.metrics.revocationRejected['unknown-key']).toBeGreaterThan(0);
      expect(s.app.metrics.revocationRejected['malformed']).toBeGreaterThan(0);
      expect(s.app.metrics.revocationRejected['replay']).toBeGreaterThan(0);
      // Her only room closed with her (unloaded): what is stored is what counts.
      await sleep(300);
      expect(await storedText(f.documentId)).toBe('before ');
      expect(everAcknowledged(mallory, attempted)).toBe(false);
    } finally {
      clearInterval(forging);
    }
  });

  it('after an outage, every connection is re-checked before heartbeats are trusted again', async () => {
    const f = await fixture();
    const s = await startTrusted();
    const reader = await join(s, f, 'VIEW');
    const writer = await join(s, f);
    proxy.cut();
    await waitFor(() => !s.app.access.channelTrusted(), 3_000, 'distrust');
    backend.setAccess(userOf(reader), f.documentId, null); // revoked during the outage, idle
    await sleep(200);
    expect(reader.state).toBe('authenticated');
    proxy.restore();
    expect(await reader.waitClosed(5_000)).toBe('access-revoked');
    await waitFor(() => s.app.access.channelTrusted(), 5_000, 'trust again');
    writer.type('fine');
    await writer.waitPersisted();
  });

  it('while the channel is untrusted, readers are re-checked on the degraded interval (fail-open)', async () => {
    const f = await fixture();
    const s = await startTrusted({ COLLAB_DEGRADED_RECHECK_INTERVAL_MS: '1000' });
    const reader = await join(s, f, 'VIEW');
    const other = await join(s, f, 'VIEW');
    proxy.cut();
    stopHeartbeats();
    await waitFor(() => !s.app.access.channelTrusted(), 3_000, 'distrust');
    // The backend down too: the degraded sweep fails open, nobody is closed for it.
    backend.down = true;
    await sleep(2_500);
    expect([reader.state, other.state]).toEqual(['authenticated', 'authenticated']);
    backend.down = false;
    backend.setAccess(userOf(reader), f.documentId, null);
    expect(await reader.waitClosed(3_500)).toBe('access-revoked');
    expect(other.state).toBe('authenticated');
  });
});
