/**
 * When a client of the collaboration server tries again (Phase 5 M6).
 *
 * Many clients lose their connection at the same moment when an instance dies, restarts or
 * refuses everyone because the backend is down. If they all try again after the same fixed delay,
 * they arrive together and the next instance (and the backend's authorize endpoint) takes the
 * whole crowd at once, then again at the same cadence. The delay is therefore random within a
 * window that doubles with each consecutive failure:
 *
 * - **attempt 0** (the first try after a drop): anywhere in `[0, RECONNECT_SPREAD_MS]`, so a crowd
 *   is spread over that window ("full jitter") while a lone client usually comes back quickly;
 * - **attempt n ≥ 1**: in the upper half of `min(RECONNECT_MAX_MS, RECONNECT_SPREAD_MS × 2ⁿ)`
 *   ("equal jitter"), so repeated failures always wait longer, never by luck almost nothing.
 *
 * The web client adds this to the provider's own one-second pause after a drop; the load harness
 * uses the same function to model real clients.
 */
export const RECONNECT_SPREAD_MS = 2_000;
export const RECONNECT_MAX_MS = 30_000;

export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const n = Number.isFinite(attempt) ? Math.max(0, Math.min(Math.floor(attempt), 30)) : 0;
  const window = Math.min(RECONNECT_MAX_MS, RECONNECT_SPREAD_MS * 2 ** n);
  const floor = n === 0 ? 0 : window / 2;
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.round(floor + r * (window - floor));
}
