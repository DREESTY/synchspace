import { describe, expect, it } from 'vitest';
import { RECONNECT_MAX_MS, RECONNECT_SPREAD_MS, reconnectDelayMs } from './reconnect.js';

describe('reconnectDelayMs', () => {
  it('spreads the first try over the whole window, from no wait at all', () => {
    expect(reconnectDelayMs(0, () => 0)).toBe(0);
    expect(reconnectDelayMs(0, () => 0.5)).toBe(RECONNECT_SPREAD_MS / 2);
    expect(reconnectDelayMs(0, () => 1)).toBe(RECONNECT_SPREAD_MS);
  });

  it('waits at least half a doubling window after each further failure', () => {
    expect(reconnectDelayMs(1, () => 0)).toBe(RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(1, () => 1)).toBe(2 * RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(2, () => 0)).toBe(2 * RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(2, () => 1)).toBe(4 * RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(3, () => 0)).toBe(4 * RECONNECT_SPREAD_MS);
  });

  it('never grows past the cap, however many failures', () => {
    for (const attempt of [4, 5, 10, 1_000, Number.MAX_SAFE_INTEGER]) {
      expect(reconnectDelayMs(attempt, () => 1)).toBe(RECONNECT_MAX_MS);
      expect(reconnectDelayMs(attempt, () => 0)).toBe(RECONNECT_MAX_MS / 2);
    }
  });

  it('grows with failures: the least wait of a later attempt is never below an earlier one', () => {
    for (let n = 1; n < 10; n++) {
      expect(reconnectDelayMs(n, () => 0)).toBeGreaterThanOrEqual(reconnectDelayMs(n - 1, () => 0));
    }
  });

  it('treats odd inputs as the nearest sensible attempt and random value', () => {
    expect(reconnectDelayMs(-3, () => 1)).toBe(RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(Number.NaN, () => 1)).toBe(RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(1.9, () => 1)).toBe(2 * RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(0, () => 7)).toBe(RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs(0, () => -1)).toBe(0);
  });

  it('spreads a crowd: 2 000 first tries are close to uniform over the window', () => {
    let seed = 42;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const buckets = new Array(10).fill(0) as number[];
    for (let i = 0; i < 2_000; i++) {
      const d = reconnectDelayMs(0, random);
      buckets[Math.min(9, Math.floor((d / RECONNECT_SPREAD_MS) * 10))]!++;
    }
    for (const b of buckets) expect(b).toBeGreaterThan(140); // 200 expected in each
    expect(Math.max(...buckets)).toBeLessThan(260);
  });
});
