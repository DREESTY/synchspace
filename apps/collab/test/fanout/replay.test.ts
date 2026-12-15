import { describe, expect, it } from 'vitest';
import { ReplayGuard, Sender } from '../../src/fanout/replay.js';

const OWN = Buffer.alloc(16, 0);
const A = Buffer.alloc(16, 1);
const B = Buffer.alloc(16, 2);
const T = 1_765_800_000_000;

function guard(opts: Partial<ConstructorParameters<typeof ReplayGuard>[0]> = {}) {
  return new ReplayGuard({ ownId: OWN, maxSkewMs: 30_000, ...opts });
}

describe('fan-out replay protection (M2b)', () => {
  it('Sender: random 16-byte id, seq 1, 2, 3…', () => {
    const s = new Sender();
    expect(s.id).toHaveLength(16);
    expect(s.idHex).toMatch(/^[0-9a-f]{32}$/);
    expect(new Sender().idHex).not.toBe(s.idHex);
    expect([s.next(), s.next(), s.next()]).toEqual([1, 2, 3]);
    expect(() => new Sender(Buffer.alloc(8))).toThrow(/16 bytes/);
  });

  it('Sender refuses to wrap around', () => {
    const s = new Sender();
    (s as unknown as { seq: number }).seq = Number.MAX_SAFE_INTEGER - 1;
    expect(s.next()).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => s.next()).toThrow(/exhausted/);
  });

  it('ignores its own messages', () => {
    expect(guard().accept(Buffer.from(OWN), 1, T, T)).toBe('own');
  });

  it('accepts increasing seqs with gaps; refuses equal and lower ones (replay)', () => {
    const g = guard();
    expect(g.accept(A, 5, T, T)).toBe('ok');
    expect(g.accept(A, 5, T, T)).toBe('replay');
    expect(g.accept(A, 4, T, T)).toBe('replay');
    expect(g.accept(A, 9, T, T)).toBe('ok');
    expect(g.accept(A, 6, T, T)).toBe('replay');
    // Senders are independent.
    expect(g.accept(B, 1, T, T)).toBe('ok');
    expect(g.accept(B, 2, T, T)).toBe('ok');
  });

  it('refuses messages outside the skew window either way (stale), at the exact boundary too', () => {
    const g = guard();
    expect(g.accept(A, 1, T - 30_000, T)).toBe('ok');
    expect(g.accept(A, 2, T + 30_000, T)).toBe('ok');
    expect(g.accept(A, 3, T - 30_001, T)).toBe('stale');
    expect(g.accept(A, 4, T + 30_001, T)).toBe('stale');
    // A stale message records nothing.
    expect(g.accept(A, 3, T, T)).toBe('ok');
  });

  it('forgets idle senders only when their old messages are stale anyway', () => {
    const g = guard({ idleMs: 1 }); // raised to 2 × skew + 1 s
    expect(g.accept(A, 10, T, T)).toBe('ok');
    g.expire(T + 60_000);
    expect(g.size).toBe(1);
    // Replayed just before it would be forgotten: still a replay.
    expect(g.accept(A, 10, T, T + 30_000)).toBe('replay');
    g.expire(T + 30_000 + 61_001);
    expect(g.size).toBe(0);
    // Once forgotten, the old message is refused by freshness, even with the sender's clock
    // 30 s ahead of ours.
    expect(g.accept(A, 10, T + 30_000, T + 30_000 + 61_001)).toBe('stale');
  });

  it('bounds the number of senders it tracks (no unbounded memory)', () => {
    const g = guard({ maxSenders: 3 });
    for (let i = 1; i <= 3; i++) expect(g.accept(Buffer.alloc(16, 10 + i), 1, T, T)).toBe('ok');
    expect(g.accept(Buffer.alloc(16, 99), 1, T, T)).toBe('too-many-senders');
    // Known senders keep working.
    expect(g.accept(Buffer.alloc(16, 11), 2, T, T)).toBe('ok');
    // Room is made by expiry of idle senders, oldest first.
    expect(g.accept(Buffer.alloc(16, 99), 1, T + 10 * 60_000 + 1, T + 10 * 60_000 + 1)).toBe('ok');
    expect(g.size).toBe(1);
  });

  it('keeps recently seen senders, evicting only the idle ones', () => {
    const g = guard({ maxSenders: 2 });
    expect(g.accept(A, 1, T, T)).toBe('ok');
    expect(g.accept(B, 1, T, T)).toBe('ok');
    const later = T + 9 * 60_000;
    expect(g.accept(A, 2, later, later)).toBe('ok'); // A seen again: most recent
    const now = T + 10 * 60_000 + 1; // B idle > 10 min, A not
    expect(g.accept(Buffer.alloc(16, 3), 1, now, now)).toBe('ok');
    expect(g.accept(A, 2, now, now)).toBe('replay');
  });

  it('forget() drops one sender', () => {
    const g = guard();
    g.accept(A, 3, T, T);
    g.forget(A);
    expect(g.size).toBe(0);
  });

  it('refuses a nonsensical skew', () => {
    expect(() => guard({ maxSkewMs: 0 })).toThrow();
    expect(() => guard({ maxSkewMs: 1.5 })).toThrow();
  });
});
