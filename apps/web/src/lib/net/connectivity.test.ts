import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, json } from '@/test/fetch-mock';
import {
  getConnectivity,
  reportUnreachable,
  subscribeConnectivity,
  watchConnectivity,
} from './connectivity';

let network = true;
const go = (online: boolean) => {
  network = online;
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
};
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  network = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => network);
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe('connectivity', () => {
  it('goes offline at once, and online only after the server confirmed the session', async () => {
    let confirm!: () => void;
    const verify = vi.fn(() => new Promise<void>((r) => (confirm = r)));
    stop = watchConnectivity({ verify, probe: async () => true });
    const seen: string[] = [];
    const off = subscribeConnectivity(() => seen.push(getConnectivity()));
    go(false);
    expect(getConnectivity()).toBe('offline');
    go(true);
    await tick();
    expect(getConnectivity()).toBe('verifying'); // network back, nothing confirmed
    confirm();
    await tick();
    expect(seen).toEqual(['offline', 'verifying', 'online']);
    off();
  });

  it('a verification that started before another interruption cannot end it', async () => {
    const confirms: (() => void)[] = [];
    stop = watchConnectivity({
      verify: () => new Promise<void>((r) => confirms.push(r)),
      probe: async () => true,
    });
    go(false);
    go(true);
    await tick();
    go(false); // drops again while the first verification is under way
    confirms[0]!(); // its answer arrives late
    await tick();
    expect(getConnectivity()).toBe('offline');
    go(true);
    await tick();
    confirms[1]!();
    await tick();
    expect(getConnectivity()).toBe('online');
  });

  it('the server refusing to answer keeps it offline and is retried, less and less often', async () => {
    const verify = vi.fn(() => Promise.reject(new Error('500')));
    const probe = vi.fn(async () => true);
    stop = watchConnectivity({ verify, probe });
    reportUnreachable();
    expect(getConnectivity()).toBe('offline');
    await tick(1_000);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(getConnectivity()).toBe('offline');
    await tick(1_999);
    expect(verify).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(verify).toHaveBeenCalledTimes(2);
    verify.mockImplementation(async () => undefined as never);
    await tick(4_000);
    expect(getConnectivity()).toBe('online');
  });

  it('while unreachable, only the public health endpoint is asked: the session is left alone', async () => {
    const verify = vi.fn(async () => undefined);
    let up = false;
    const calls = mockFetch(() => (up ? json(200, {}) : Promise.reject(new TypeError('down'))));
    stop = watchConnectivity({ verify });
    reportUnreachable();
    await tick(10_000);
    expect(calls.length).toBeGreaterThan(1);
    expect(new Set(calls.map((c) => c.url))).toEqual(new Set(['/api/v1/health']));
    expect(calls.every((c) => c.init.credentials === 'omit')).toBe(true);
    expect(verify).not.toHaveBeenCalled();
    up = true;
    await tick(30_000);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(getConnectivity()).toBe('online');
  });

  it('without a network nothing is sent, but the session is still watched', async () => {
    const calls = mockFetch(() => json(200, {}));
    const whileOffline = vi.fn();
    stop = watchConnectivity({ verify: async () => undefined, whileOffline });
    go(false);
    await tick(60_000);
    expect(calls).toEqual([]);
    expect(whileOffline).toHaveBeenCalled();
  });
});
