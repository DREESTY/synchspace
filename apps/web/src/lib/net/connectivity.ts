import { useSyncExternalStore } from 'react';

/**
 * Whether what this tab shows is backed by the server (Phase 6 M3).
 *
 * - `online`: the server answers and, since the last interruption, confirmed who is signed in.
 * - `offline`: the browser has no network, or a request could not reach the server.
 * - `verifying`: the network is back; the session is being confirmed. Still not verified.
 *
 * Going offline is immediate. Coming back is not: the server must be reachable and the session
 * confirmed (`verify`) first. While offline the only request made is the probe below.
 */
export type Connectivity = 'online' | 'offline' | 'verifying';

export interface ConnectivityDeps {
  /** Confirms the session with the server. Rejects when it could not be asked. */
  verify: () => Promise<unknown>;
  /** Runs while offline: the session may end (its cookie expires) without any network. */
  whileOffline?: () => void;
  /** Is the server reachable? Must not touch the session (a refresh rotates its token). */
  probe?: () => Promise<boolean>;
}

const FIRST_PROBE_MS = 1_000;
const MAX_PROBE_MS = 30_000;
const PROBE_TIMEOUT_MS = 10_000;

let state: Connectivity = 'online';
let deps: ConnectivityDeps | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let delay = FIRST_PROBE_MS;
/** Bumped by every interruption: an attempt that started before one must not end it. */
let attempt = 0;
const listeners = new Set<() => void>();

const browserOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

function set(next: Connectivity) {
  if (next === state) return;
  state = next;
  for (const l of [...listeners]) l();
}

async function defaultProbe(): Promise<boolean> {
  const abort = new AbortController();
  const t = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch('/api/v1/health', {
      cache: 'no-store',
      credentials: 'omit',
      signal: abort.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function schedule() {
  clearTimeout(timer);
  if (!deps) return;
  timer = setTimeout(() => void reconnect(), delay);
  delay = Math.min(delay * 2, MAX_PROBE_MS);
}

function interrupted() {
  attempt++;
  delay = FIRST_PROBE_MS;
  set('offline');
  schedule();
}

async function reconnect(): Promise<void> {
  clearTimeout(timer);
  const d = deps;
  if (!d || state === 'online') return;
  if (!browserOnline()) {
    d.whileOffline?.();
    schedule();
    return;
  }
  const mine = ++attempt;
  const current = () => mine === attempt && deps === d;
  if (!(await (d.probe ?? defaultProbe)())) {
    if (!current()) return;
    d.whileOffline?.();
    set('offline');
    schedule();
    return;
  }
  if (!current()) return;
  set('verifying');
  try {
    await d.verify();
  } catch {
    if (!current()) return;
    set('offline');
    schedule();
    return;
  }
  if (!current()) return;
  delay = FIRST_PROBE_MS;
  set('online');
}

export function getConnectivity(): Connectivity {
  return state;
}

export function subscribeConnectivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A request could not reach the server (not an error answer: those are answers). */
export function reportUnreachable(): void {
  if (deps && state === 'online') interrupted();
}

/** Starts watching (the AuthProvider does, once per page). Returns how to stop. */
export function watchConnectivity(d: ConnectivityDeps): () => void {
  deps = d;
  const onOffline = () => interrupted();
  const onOnline = () => {
    if (state === 'online') return;
    delay = FIRST_PROBE_MS;
    set('verifying');
    void reconnect();
  };
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);
  if (!browserOnline()) interrupted();
  return () => {
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', onOnline);
    clearTimeout(timer);
    attempt++;
    if (deps === d) deps = null;
    delay = FIRST_PROBE_MS;
    set('online');
  };
}

export function useConnectivity(): Connectivity {
  return useSyncExternalStore(subscribeConnectivity, getConnectivity, () => 'online');
}

/** True when actions that need the server may be used. */
export function useServerReady(): boolean {
  return useConnectivity() === 'online';
}

export const NEEDS_SERVER = 'Not available offline: this needs a connection to the server.';
