import type { Connection } from '@hocuspocus/server';
import * as encoding from 'lib0/encoding';
import pino from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { AuthorizeInput, AuthorizeResult, Authorizer } from '../src/auth/authorizer.js';
import { BackendUnavailableError } from '../src/auth/authorizer.js';
import type { JwksCache } from '../src/auth/jwks.js';
import { AccessControl, type Clock, RoomSession } from '../src/extensions/access-control.js';
import { RevocationSubscriber } from '../src/extensions/revocation-subscriber.js';
import { devPublicKeyDer, keyIdOf, parseVerifyKeys } from '../src/extensions/revocation-auth.js';
import { Metrics } from '../src/metrics.js';
import { keyFromLabel, signEnvelope } from './support/revocation-signing.js';

/**
 * The write lease against the revocation channel, end to end inside one process with fake clocks:
 * signed messages go through the real verifier, sequence tracker and access control, and writes
 * through the real `beforeHandleMessage`. Phase 5 M2r: R2–R9 and the maximum enforcement window.
 *
 * Time: `true` is real time in the test's world; the collab server reads `mono` (never adjusted)
 * and `wall` (which can jump); the backend stamps `sentAt` with its own wall clock.
 */
const LEASE = 3_000;
const T0 = 1_765_000_000_000;

class FakeClock {
  /** True time (the backend's wall clock is this plus `backendSkew`). */
  now = T0;
  /** The collab server's clocks. */
  mono = 50_000;
  wall = T0;
  /** Time passes: every clock moves. */
  advance(ms: number): void {
    this.now += ms;
    this.mono += ms;
    this.wall += ms;
  }
}

class StubAuthorizer implements Authorizer {
  calls: AuthorizeInput[] = [];
  answer: 'granted' | 'not_found' | 'down' = 'granted';
  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    this.calls.push(input);
    if (this.answer === 'down') throw new BackendUnavailableError('down');
    if (this.answer === 'not_found') return { kind: 'not_found' };
    return {
      kind: 'granted',
      grant: {
        userId: 'u1',
        sessionId: 's1',
        workspaceId: 'w1',
        documentId: 'd1',
        access: 'EDIT',
        readOnly: false,
        tokenExpiresAt: Date.now() + 3_600_000,
      },
    };
  }
  async initialContent(): Promise<never> {
    throw new Error('unused');
  }
}

const INSTANCE = '3f1c9a52-6d1e-4c7b-9a0e-2b7d5f8c1e40';

let clock: FakeClock;
let authorizer: StubAuthorizer;
let metrics: Metrics;
let access: AccessControl;
let subscriber: RevocationSubscriber;
let seq: number;
/** The backend's wall clock minus the true time. */
let backendSkew: number;
const warnings: string[] = [];

function setup(): void {
  clock = new FakeClock();
  const wallClock: Clock = { monotonic: () => clock.mono, wall: () => clock.wall };
  authorizer = new StubAuthorizer();
  metrics = new Metrics();
  const logger = pino({ level: 'warn' }, { write: (line: string) => void warnings.push(line) });
  warnings.length = 0;
  access = new AccessControl({
    authorizer,
    keys: {} as JwksCache,
    issuer: 'i',
    audience: 'a',
    logger,
    metrics,
    maxUpdateBytes: 1 << 20,
    recheckIntervalMs: 0,
    writeLeaseMs: LEASE,
    degradedRecheckIntervalMs: 0,
    clock: wallClock,
  });
  subscriber = new RevocationSubscriber({
    redisUrl: 'redis://unused',
    logger,
    metrics,
    keys: parseVerifyKeys(undefined, false),
    clock: wallClock,
    onMessage: (m) => access.onRevocationMessage(m),
    onResync: () => {},
    onUntrusted: () => access.onUntrustedMessage(),
  });
  seq = 0;
  backendSkew = 0;
}

/** The backend publishes a heartbeat now; it reaches the collab server `delay` ms later. */
function heartbeat(opts: { delay?: number; failures?: number; instance?: string } = {}): string {
  const sentAt = clock.now + backendSkew; // the backend's wall clock at sending
  const m = signEnvelope({
    instance: opts.instance ?? INSTANCE,
    seq: ++seq,
    sentAt,
    event: {
      scope: 'HEARTBEAT',
      instance: opts.instance ?? INSTANCE,
      failures: opts.failures ?? 0,
    },
  });
  if (opts.delay) clock.advance(opts.delay);
  subscriber.handle(m);
  return m;
}

function event(e: Record<string, unknown>, instance = INSTANCE): string {
  const m = signEnvelope({
    instance,
    seq: ++seq,
    sentAt: clock.now + backendSkew,
    event: e,
  });
  subscriber.handle(m);
  return m;
}

/** A connected editor whose access was checked by the backend now. */
async function connectedEditor(): Promise<RoomSession> {
  const s = new RoomSession('u1', 's1', 'w1', 'd1', 'room', 'token', Date.now() + 3_600_000);
  s.accepted = true;
  s.readOnly = false;
  s.access = 'EDIT';
  s.connection = fakeConnection();
  (access as unknown as { sessions: Set<RoomSession> }).sessions.add(s);
  await access.recheckAll('fail-closed');
  return s;
}

function fakeConnection(): Connection {
  return {
    readOnly: false,
    sendStateless: () => {},
    close: () => {},
    requestToken: () => {},
  } as unknown as Connection;
}

/** A Hocuspocus sync-update message (a document write), with an empty Yjs update. */
function writeMessage(): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarString(e, 'room');
  encoding.writeVarUint(e, 0); // Sync
  encoding.writeVarUint(e, 2); // update
  encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(new Y.Doc()));
  return encoding.toUint8Array(e);
}

/** Tries a write; returns how many backend calls it took and whether it was applied. */
async function write(s: RoomSession): Promise<{ backendCalls: number; applied: boolean }> {
  const before = authorizer.calls.length;
  let applied = true;
  try {
    await access.beforeHandleMessage({
      context: { session: s },
      update: writeMessage(),
      document: new Y.Doc(),
      documentName: 'room',
      connection: s.connection,
    } as never);
  } catch {
    applied = false;
  }
  return { backendCalls: authorizer.calls.length - before, applied };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

beforeEach(setup);

describe('write lease on the monotonic clock', () => {
  it('heartbeats carry the lease: no backend call per write while they flow', async () => {
    heartbeat();
    heartbeat({ delay: 0 });
    await settle();
    const s = await connectedEditor();
    for (let i = 0; i < 10; i++) {
      clock.advance(1_000);
      heartbeat();
      expect(await write(s)).toEqual({ backendCalls: 0, applied: true });
    }
    expect(access.channelTrusted()).toBe(true);
  });

  it('heartbeats stop: the lease ends exactly LEASE after the last one was sent (R2)', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    clock.advance(1_000);
    heartbeat(); // the last one
    clock.advance(LEASE);
    expect(access.leaseValid(s)).toBe(true); // exactly at the bound
    clock.advance(1);
    expect(access.leaseValid(s)).toBe(false);
    expect(access.channelTrusted()).toBe(false);
    // Backend reauthorization: the write waits for a check, which revokes it.
    authorizer.answer = 'not_found';
    expect(await write(s)).toEqual({ backendCalls: 1, applied: false });
    expect(s.closed).toBe('access-revoked');
    expect(authorizer.calls.at(-1)?.purpose).toBe('RECHECK');
  });

  it('when trust is lost, writes fall back to backend checks: granted, revoked, unreachable', async () => {
    heartbeat();
    await settle();
    const s = await connectedEditor();
    clock.advance(LEASE + 1);
    expect(await write(s)).toEqual({ backendCalls: 1, applied: true }); // granted: lease renewed
    expect(await write(s)).toEqual({ backendCalls: 0, applied: true }); // within the new lease
    clock.advance(LEASE + 1);
    authorizer.answer = 'down';
    expect(await write(s)).toEqual({ backendCalls: 1, applied: false }); // fail closed
    expect(s.closed).toBe('unavailable');
  });

  it('a wall clock set back (10 s, 1 h) never stretches a lease', async () => {
    for (const jump of [10_000, 3_600_000]) {
      setup();
      heartbeat();
      heartbeat();
      await settle();
      const s = await connectedEditor();
      clock.wall -= jump; // NTP step backwards, or an operator
      // Further real heartbeats now look `jump` ms in the future: stale, never evidence.
      for (let i = 0; i < 3; i++) {
        clock.advance(1_000);
        heartbeat();
      }
      expect(metrics.staleHeartbeats).toBe(3);
      clock.advance(LEASE - 3_000 + 1);
      expect(access.leaseValid(s)).toBe(false);
      expect(access.channelTrusted()).toBe(false);
      // The jump itself was noticed (its heartbeats look 'from the future') and every room
      // re-checked then; a write after that check's lease asks the backend again.
      expect(metrics.clockDistrust).toBe(1);
      clock.advance(LEASE + 1);
      expect(await write(s)).toEqual({ backendCalls: 1, applied: true });
    }
  });

  it('a wall clock set forward (10 s, 1 h) makes heartbeats stale; the lease still runs on time', async () => {
    for (const jump of [10_000, 3_600_000]) {
      setup();
      heartbeat();
      heartbeat();
      await settle();
      const s = await connectedEditor();
      clock.wall += jump;
      clock.advance(1_000);
      heartbeat();
      expect(metrics.staleHeartbeats).toBe(1);
      // Not cut short either: the check 1 s ago still holds for the rest of its lease.
      expect(access.leaseValid(s)).toBe(true);
      clock.advance(LEASE - 1_000 + 1);
      expect(access.leaseValid(s)).toBe(false);
    }
  });

  it('the backend clock jumping (±10 s, ±1 h) makes its heartbeats stale, never fresher', async () => {
    for (const jump of [10_000, -10_000, 3_600_000, -3_600_000]) {
      setup();
      heartbeat();
      heartbeat();
      await settle();
      const s = await connectedEditor();
      backendSkew = jump;
      for (let i = 0; i < 5; i++) {
        clock.advance(1_000);
        heartbeat();
      }
      expect(metrics.staleHeartbeats).toBe(5);
      expect(access.leaseValid(s)).toBe(false);
      expect(access.channelTrusted()).toBe(false);
    }
  });

  it('a delayed heartbeat covers only up to when it was sent (R4)', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    for (let i = 0; i < 5; i++) {
      clock.advance(1_000); // the check's own lease runs out; heartbeats carry it
      heartbeat();
    }
    clock.advance(1_000);
    const sentMono = clock.mono;
    heartbeat({ delay: 1_200 }); // sent now, received 1.2 s later
    expect(metrics.staleHeartbeats).toBe(0);
    expect(metrics.revocationClockSkewMs).toBe(1_200);
    // Valid until sent + LEASE, not received + LEASE.
    clock.advance(sentMono + LEASE - clock.mono);
    expect(access.leaseValid(s)).toBe(true);
    clock.advance(1);
    expect(access.leaseValid(s)).toBe(false);
  });

  it('a heartbeat delayed past 1.5 s is not evidence at all', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    clock.advance(LEASE - 100);
    heartbeat({ delay: 1_501 });
    expect(metrics.staleHeartbeats).toBe(1);
    expect(access.leaseValid(s)).toBe(false);
  });

  it(`the maximum window: a lost revocation stops writes within LEASE + 1 s of its publication`, async () => {
    // Worst cases over the clocks the freshness check admits: the backend's clock up to 1 s ahead
    // of ours, and delivery delays up to the 1.5 s cut-off. The revocation is published right
    // after the last heartbeat that gets through, and is lost (the channel dies with it).
    let worst = 0;
    for (const skew of [-1_000, -500, 0, 500, 999, 1_000]) {
      for (const delay of [0, 1, 250, 500, 999, 1_000, 1_499, 1_500, 2_000, 2_500]) {
        setup();
        backendSkew = skew;
        heartbeat();
        heartbeat();
        await settle();
        const s = await connectedEditor();
        for (let i = 0; i < 5; i++) {
          clock.advance(1_000); // heartbeats every second, as the backend sends them
          heartbeat();
        }
        clock.advance(1_000);
        const sentTrue = clock.mono;
        // From the revocation on (published 1 ms after this heartbeat is sent, and lost), the
        // backend answers "no access" to any check.
        authorizer.answer = 'not_found';
        heartbeat({ delay });
        await settle();
        const published = sentTrue + 1;
        if (s.closed) continue; // a re-check (a gap) already closed it: no window at all
        // Find the last moment a write still goes through without asking the backend.
        let lastFree = Number.NEGATIVE_INFINITY;
        for (let t = published; t <= published + LEASE + 3_000; t += 1) {
          clock.mono = t;
          if (access.leaseValid(s)) lastFree = t;
        }
        const window = lastFree - published;
        worst = Math.max(worst, window);
        expect(window, `skew ${skew}, delay ${delay}`).toBeLessThanOrEqual(LEASE + 1_000);
      }
    }
    // The bound is reached (not just respected): clock skew of 1 s, delay of 1 s.
    expect(worst).toBe(LEASE + 1_000 - 1);
  });
});

describe('what may extend trust: only authentic, fresh, in-order heartbeats', () => {
  it('forged heartbeats (unsigned, unknown key, tampered, re-signed payload) extend nothing (R1, R2)', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    const other = keyFromLabel('syncspace/test/attacker-key');
    const forged = (n: number): string[] => {
      const payload = {
        instance: INSTANCE,
        seq: seq + n,
        sentAt: clock.wall,
        event: { scope: 'HEARTBEAT', instance: INSTANCE, failures: 0 },
      };
      const real = signEnvelope(payload);
      const [p, k, , sig] = real.split('.');
      const otherPayload = Buffer.from(
        JSON.stringify({ v: 1, ...payload, seq: seq + n + 1 }),
      ).toString('base64url');
      return [
        JSON.stringify({ scope: 'HEARTBEAT', instance: INSTANCE, failures: 0 }), // Phase 4 format
        signEnvelope(payload, other), // someone else's key
        `${p}.${keyIdOf(devPublicKeyDer())}.${otherPayload}.${sig}`, // payload swapped
        `${p}.${k}.${otherPayload}.${'A'.repeat(86)}`, // signature zeroed
      ];
    };
    for (let i = 0; i < 6; i++) {
      clock.advance(1_000);
      for (const m of forged(i)) subscriber.handle(m);
    }
    expect(metrics.heartbeats).toBe(2); // only the two real ones
    expect(access.leaseValid(s)).toBe(false);
    expect(access.channelTrusted()).toBe(false);
    expect(metrics.revocationRejected).toEqual({
      malformed: 6,
      'unknown-key': 6,
      'bad-signature': 12,
    });
    authorizer.answer = 'not_found';
    expect(await write(s)).toEqual({ backendCalls: 1, applied: false });
  });

  it('replayed heartbeats are refused and extend nothing (R3)', async () => {
    const captured = [heartbeat(), heartbeat()];
    await settle();
    const s = await connectedEditor();
    for (let i = 0; i < 6; i++) {
      clock.advance(1_000);
      for (const m of captured) subscriber.handle(m);
    }
    expect(metrics.revocationRejected).toEqual({ replay: 12 });
    expect(metrics.heartbeats).toBe(2);
    expect(access.leaseValid(s)).toBe(false);
  });

  it('a missing message (sequence hole) ends coverage and re-checks every room (R7)', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    clock.advance(1_000);
    heartbeat();
    const gaps = metrics.channelGaps;
    const calls = authorizer.calls.length;
    authorizer.answer = 'down'; // the re-check can't complete (fail-open: nobody is closed)
    seq++; // the backend's GRANT event, lost in transit
    clock.advance(100);
    heartbeat();
    await settle();
    expect(metrics.channelGaps).toBe(gaps + 1);
    expect(authorizer.calls.length).toBe(calls + 1); // re-check attempted
    expect(s.closed).toBeUndefined();
    // Later heartbeats are trusted again, but they vouch only for checks made after the hole:
    // this editor's last check predates it, so once that check's own lease is over, writes wait.
    for (let i = 0; i < 3; i++) {
      clock.advance(1_000);
      heartbeat();
    }
    expect(access.channelTrusted()).toBe(true);
    expect(access.leaseValid(s)).toBe(false);
    authorizer.answer = 'not_found';
    expect(await write(s)).toEqual({ backendCalls: 1, applied: false });
  });

  it('a hole revealed by an event, a new backend instance, or a changed failure count: all re-check', async () => {
    heartbeat();
    heartbeat();
    await settle();
    await connectedEditor();
    const calls = () => authorizer.calls.length;
    let before = calls();
    seq++;
    event({ scope: 'USER', userId: 'someone-else' }); // hole revealed by an event
    await settle();
    expect(calls()).toBe(before + 1);
    before = calls();
    heartbeat({ failures: 1 }); // the backend says it failed to publish
    await settle();
    expect(calls()).toBe(before + 1);
    before = calls();
    seq = 0;
    heartbeat({ instance: 'a9e0d7c4-0f3b-4e6a-8d2c-7b1e5f9a3c60' }); // restarted backend
    await settle();
    expect(calls()).toBe(before + 1);
  });

  it('an authentic message with an unknown scope re-checks every room, fail-closed (R6)', async () => {
    heartbeat();
    await settle();
    const s = await connectedEditor();
    authorizer.answer = 'not_found';
    event({ scope: 'SOMETHING_NEW', detail: 1 });
    await settle();
    expect(s.closed).toBe('access-revoked');
  });

  it('10 000 forged or garbage messages: no backend call, no re-check, a handful of log lines (R5)', async () => {
    heartbeat();
    await settle();
    await connectedEditor();
    const calls = authorizer.calls.length;
    const rechecks = metrics.rechecks;
    const other = keyFromLabel('syncspace/test/attacker-key');
    const real = signEnvelope({
      instance: INSTANCE,
      seq: 99,
      sentAt: clock.wall,
      event: { scope: 'WORKSPACE', workspaceId: 'w1' },
    });
    const [p, k, body] = real.split('.');
    const kinds = [
      () => 'x'.repeat(Math.floor(Math.random() * 100)),
      () => JSON.stringify({ scope: 'WORKSPACE', workspaceId: 'w1' }),
      () =>
        signEnvelope(
          {
            instance: INSTANCE,
            seq: 1e6,
            sentAt: clock.wall,
            event: { scope: 'USER', userId: 'u1' },
          },
          other,
        ),
      () => `${p}.${k}.${body}.${Buffer.alloc(64, Math.random() * 255).toString('base64url')}`,
      () => `SSRV2.${k}.${body}.x`,
      () => 'S'.repeat(70_000),
    ];
    for (let i = 0; i < 10_000; i++) {
      clock.mono += 2; // within the verification budget (500/s): every one is really checked
      subscriber.handle(kinds[i % kinds.length]!());
    }
    await settle();
    expect(authorizer.calls.length).toBe(calls);
    expect(metrics.rechecks).toBe(rechecks);
    expect(Object.values(metrics.revocationRejected).reduce((a, b) => a + b, 0)).toBe(10_000);
    // One line per reason per minute, at most.
    const refusedLines = warnings.filter((l) => l.includes('revocation subscriber'));
    expect(refusedLines.length).toBeLessThanOrEqual(Object.keys(metrics.revocationRejected).length);
    // And none of them quotes a message.
    expect(refusedLines.join('\n')).not.toContain(body!);
  });
});

const OTHER = 'a9e0d7c4-0f3b-4e6a-8d2c-7b1e5f9a3c60';

/** Seq per instance, for tests with two backend instances. */
const seqs = new Map<string, number>();
function heartbeatFrom(instance: string, delay = 0): void {
  const n = (seqs.get(instance) ?? 0) + 1;
  seqs.set(instance, n);
  const m = signEnvelope({
    instance,
    seq: n,
    sentAt: clock.now + backendSkew,
    event: { scope: 'HEARTBEAT', instance, failures: 0 },
  });
  if (delay) clock.advance(delay);
  subscriber.handle(m);
}

/** The last moment after `published` a write still goes through without a backend check. */
function lastFreeWrite(s: RoomSession, published: number): number {
  let lastFree = Number.NEGATIVE_INFINITY;
  const start = clock.mono;
  for (let t = published; t <= published + LEASE + 15_000; t += 10) {
    clock.mono = t;
    if (access.leaseValid(s)) lastFree = t;
  }
  clock.mono = start;
  return lastFree - published;
}

describe('review findings (M2r finalisation): no way around the LEASE + 1 s bound', () => {
  it('F1: two backend instances: heartbeats are no evidence while both are live', async () => {
    seqs.clear();
    heartbeatFrom(INSTANCE);
    heartbeatFrom(OTHER);
    await settle();
    const s = await connectedEditor();
    // OTHER commits a revocation, loses it, and is never heard from again; INSTANCE keeps
    // heartbeating. Its own sequence never reveals OTHER's loss.
    authorizer.answer = 'not_found';
    const published = clock.mono;
    for (let i = 0; i < 10; i++) {
      clock.advance(1_000);
      heartbeatFrom(INSTANCE);
    }
    await settle();
    // The write lease never outlived the check made before the revocation...
    expect(s.closed || lastFreeWrite(s, published) <= LEASE).toBeTruthy();
    // ...and once OTHER had been silent for a lease, every room was re-checked: revoked.
    expect(s.closed).toBe('access-revoked');
    expect(warnings.some((l) => l.includes('several backend instances'))).toBe(true);
  });

  it('F1: one instance replacing another (rolling deploy) re-checks when the old one goes quiet', async () => {
    seqs.clear();
    heartbeatFrom(INSTANCE);
    heartbeatFrom(INSTANCE);
    await settle();
    const s = await connectedEditor();
    heartbeatFrom(OTHER); // the new pod starts (a gap: everything re-checked)
    await settle();
    const calls = authorizer.calls.length;
    authorizer.answer = 'not_found'; // the old pod loses a revocation while shutting down
    for (let i = 0; i < 5; i++) {
      clock.advance(1_000);
      heartbeatFrom(OTHER);
    }
    await settle();
    expect(authorizer.calls.length).toBeGreaterThan(calls);
    expect(s.closed).toBe('access-revoked');
    // From then on the new instance alone carries the lease again.
    authorizer.answer = 'granted';
    const t = await connectedEditor();
    for (let i = 0; i < 5; i++) {
      clock.advance(1_000);
      heartbeatFrom(OTHER);
    }
    expect(access.channelTrusted()).toBe(true);
    expect(access.leaseValid(t)).toBe(true);
  });

  it('F2: a backend clock 10 s ahead with every message 9.5 s late (a backlog) carries no lease', async () => {
    backendSkew = 10_000;
    heartbeat(); // before the backlog: on time, so 10 s "from the future"
    await settle();
    const s = await connectedEditor();
    expect(metrics.clockDistrust).toBe(1);
    const published = clock.mono;
    authorizer.answer = 'not_found'; // a revocation, lost
    for (let i = 0; i < 10; i++) heartbeat({ delay: i === 0 ? 9_500 : 1_000 });
    expect(lastFreeWrite(s, published)).toBeLessThanOrEqual(LEASE + 1_000);
    expect(access.channelTrusted()).toBe(false);
  });

  it("F2: the backend clock jumping 10 s ahead behind a matching delay can't stretch coverage", async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    for (let i = 0; i < 3; i++) {
      clock.advance(1_000);
      heartbeat();
    }
    // The backend's clock jumps 10 s forward; from then on every message is 9.5 s late
    // (an attacker on Redis, or a backlog), so each one looks only 0.5 s "from the future".
    backendSkew = 10_000;
    const published = clock.mono + 1; // revocation published right after, and lost
    authorizer.answer = 'not_found';
    for (let i = 0; i < 10; i++) heartbeat({ delay: i === 0 ? 9_500 : 1_000 });
    await settle();
    expect(metrics.clockDistrust).toBe(1);
    expect(s.closed || lastFreeWrite(s, published) <= LEASE + 1_000).toBeTruthy();
    expect(s.closed).toBe('access-revoked'); // the jump was a gap: every room re-checked
  });

  it('F2: a delivery stall then a burst is treated like a clock jump (safe: backend checks)', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    heartbeat({ delay: 1_400 }); // stalled 1.4 s
    heartbeat(); // and the next one on time
    expect(metrics.clockDistrust).toBe(1);
    expect(access.channelTrusted()).toBe(false);
    clock.advance(LEASE + 1);
    expect(access.leaseValid(s)).toBe(false);
  });

  it('F3: a flood beyond the verification budget is dropped unverified and ends trust', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    const calls = authorizer.calls.length;
    const forged = signEnvelope(
      { instance: INSTANCE, seq: 1e6, sentAt: clock.wall, event: { scope: 'USER', userId: 'x' } },
      keyFromLabel('syncspace/test/attacker-key'),
    );
    clock.advance(1);
    const started = performance.now();
    for (let i = 0; i < 20_000; i++) subscriber.handle(forged); // all at once
    const elapsed = performance.now() - started;
    await settle();
    expect(metrics.revocationRejected['over-budget']).toBeGreaterThanOrEqual(18_000);
    // At most the burst was verified: the loop wasn't held for 20 000 signature checks.
    expect(metrics.revocationRejected['unknown-key']).toBeLessThanOrEqual(1_000);
    expect(elapsed).toBeLessThan(5_000);
    expect(access.channelTrusted()).toBe(false);
    // One re-check of every room for the whole flood (at most one per 5 s); writes then ride on
    // that check's own lease, not on heartbeats.
    expect(s.verifiedAt).toBe(clock.mono);
    expect(authorizer.calls.length - calls).toBe(1);
  });

  it('F4: an authentic message refused as stale (a far-off clock) ends trust and re-checks', async () => {
    heartbeat();
    heartbeat();
    await settle();
    const s = await connectedEditor();
    authorizer.answer = 'not_found';
    // A new backend instance whose clock is 40 s behind publishes a revocation.
    backendSkew = -40_000;
    clock.advance(1);
    event({ scope: 'USER', userId: 'u1' }, OTHER);
    await settle();
    expect(metrics.revocationRejected['stale']).toBe(1);
    expect(access.channelTrusted()).toBe(false);
    expect(s.closed).toBe('access-revoked');
  });
});
