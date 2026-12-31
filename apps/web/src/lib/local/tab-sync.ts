import * as Y from 'yjs';
import { LOCAL_RESTORE_ORIGIN } from './doc-persistence';
import { LocalStoreError, toLocalStoreError } from './idb';
import { refusedBefore, type RefusalReason, standsOn } from './refused';
import { decodeAck, type LocalUserStore } from './user-store';

/**
 * One page open in several tabs of the same user (Phase 6 M5).
 *
 * The tabs share edits through the user's store, never directly: a tab commits an edit, says "look
 * again" on a channel that carries no content, and the others read what is stored. So a tab only
 * ever takes an edit that is safely on this device, together with the record of what was refused,
 * read in the same transaction; and an edit that never reached the store is known to exist in its
 * own tab only, which the check before sending relies on (`DocPersistence.refusedBefore`).
 *
 * Connected tabs get each other's edits from the server, as before. The store matters when one of
 * them isn't connected, or is gone:
 * - an edit made without a connection is taken at once, and any connected tab sends it;
 * - an edit its own connected tab is sending is left to it for {@link ADOPT_AFTER_MS}. Still
 *   unconfirmed then, that tab has crashed or stalled, and it is taken like the others.
 *
 * Whoever takes an unconfirmed edit owes it to the server too, but never sends it together with
 * edits made elsewhere, nor while another tab may be sending it: see `Submissions`.
 */

/** Longer than the server takes to confirm a write (it stores at least every 2 s). */
export const ADOPT_AFTER_MS = 5_000;
const MAX_WAIT_MS = 60_000;
/** Connected tabs hear from the server first: they look at most this often. */
export const CONNECTED_PAUSE_MS = 250;

const nameOf = (userId: string, docId: string) => `syncspace-page:${userId}:${docId}`;

/** What is stored of this page changed: its other tabs look again. */
export function announcePage(userId: string, docId: string): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const once = new BroadcastChannel(nameOf(userId, docId));
  once.postMessage('changed');
  once.close();
}

const locks = () => (typeof navigator === 'undefined' ? undefined : navigator.locks);

/**
 * Runs `cleanup` unless a tab has the page open; null if one has. The browser itself releases the
 * lock of a tab that closed or crashed. Without Web Locks it always runs: then a tab that has the
 * page open notices that its copy is gone (`AppendResult`).
 */
export async function unlessOpen<T>(
  userId: string,
  docId: string,
  cleanup: () => Promise<T>,
): Promise<T | null> {
  const l = locks();
  if (!l) return cleanup();
  return l.request(nameOf(userId, docId), { ifAvailable: true }, (lock) =>
    lock ? cleanup() : Promise.resolve(null),
  );
}

export type Claim = { readonly granted: boolean; release(): void };

/** Whether tabs can tell which of them is sending an edit. */
export const canClaim = () => locks() !== undefined;

/**
 * The right to send the unconfirmed edits made in one session (`by`), held by one tab at a time:
 * from before it checks that they weren't refused until it knows, and has recorded, what became
 * of them. The browser takes it from a tab that closed or crashed. Without Web Locks it is always
 * granted: then a tab sends only what is its own (`canClaim`).
 */
export function claimEdits(
  userId: string,
  docId: string,
  by: string,
  onGranted: () => void,
): Claim {
  const l = locks();
  if (!l) return { granted: true, release: () => {} };
  let granted = false;
  let over = false;
  let done = () => {};
  const waiting = new AbortController();
  void l
    .request(`syncspace-send:${userId}:${docId}:${by}`, { signal: waiting.signal }, () => {
      if (over) return;
      granted = true;
      queueMicrotask(onGranted);
      return new Promise<void>((resolve) => (done = resolve));
    })
    .catch(() => {}); // no longer wanted
  return {
    get granted() {
      return granted && !over;
    },
    release: () => {
      over = true;
      done();
      if (!granted) waiting.abort();
    },
  };
}

export type TabSyncOptions = {
  userId: string;
  docId: string;
  doc: Y.Doc;
  store: Promise<LocalUserStore | null>;
  /** When this page's session began (see `refusedBefore`). */
  startedAt: number;
  /** The server is sending this tab every change, and gets every one from it. */
  connected: () => boolean;
  /** False where the page is view only: another tab's unsaved edits are not this one's to send. */
  mayTake: () => boolean;
  pending: () => Uint8Array | null;
  /** An unconfirmed edit of another tab is about to be applied: this tab owes it now. */
  onTaken: (update: Uint8Array, by: string) => void;
  /** An edit the server has was applied, read from this device. */
  onSaved?: (update: Uint8Array) => void;
  /** The server's acknowledgement as another tab may have received it. */
  onAck: (ack: string) => void;
  /** Some of what this tab holds was refused through another one. */
  onRefused: (reason: RefusalReason) => void;
  onError?: (error: LocalStoreError, operation: string) => void;
};

export class TabSync {
  private readonly channel: BroadcastChannel | null = null;
  private letGo: () => void = () => {};
  private started = false;
  private stopped = false;
  private running = false;
  private again = false;
  private lastPass = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Infinity;
  /** Rows dealt with. */
  private known = new Set<IDBValidKey>();
  /** Rows waited for, since when. */
  private waiting = new Map<IDBValidKey, number>();
  private wait = ADOPT_AFTER_MS;
  private lastAck: string | null = null;
  private readonly onVisible = () => {
    // A background tab may have been frozen, and missed what was said meanwhile.
    if (document.visibilityState === 'visible') this.look();
  };

  constructor(private readonly o: TabSyncOptions) {
    const name = nameOf(o.userId, o.docId);
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(name);
      this.channel.onmessage = () => this.look();
    }
    const released = new Promise<void>((resolve) => (this.letGo = resolve));
    void locks()
      ?.request(name, { mode: 'shared' }, () => released)
      .catch(() => {});
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.onVisible);
  }

  /** The page's own copy has been read (or won't be): from now on, follow the other tabs. */
  start(): void {
    this.started = true;
    this.look();
  }

  /** This tab stored something. */
  announce(): void {
    if (this.stopped) announcePage(this.o.userId, this.o.docId);
    else this.channel?.postMessage('changed');
  }

  /** Something changed (another tab, or this one's connection): read what is stored. */
  look(): void {
    if (!this.started || this.stopped) return;
    if (this.running) this.again = true;
    else {
      const pause = this.o.connected()
        ? Math.max(0, this.lastPass + CONNECTED_PAUSE_MS - performance.now())
        : 0;
      this.schedule(pause);
    }
  }

  private schedule(ms: number): void {
    const at = performance.now() + ms;
    if (this.stopped || at >= this.timerAt) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timerAt = Infinity;
      void this.run();
    }, ms);
  }

  private async run(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    let next = Infinity;
    try {
      next = await this.pass();
    } catch (e) {
      const err = toLocalStoreError(e);
      // Nothing was taken: what can't be read, with its refusals, is never sent.
      if (!this.stopped) this.o.onError?.(err, 'other-tabs');
      if (err.kind !== 'closed') next = this.backOff();
    }
    this.running = false;
    this.lastPass = performance.now();
    if (next === Infinity) this.wait = ADOPT_AFTER_MS;
    else this.schedule(next);
    if (this.again) {
      this.again = false;
      this.look();
    }
  }

  /** For what may take any time: waits longer each time. */
  private backOff(): number {
    const ms = this.wait;
    this.wait = Math.min(ms * 2, MAX_WAIT_MS);
    return ms;
  }

  /** Resolves in how many ms to look again by itself; Infinity: only when something changes. */
  private async pass(): Promise<number> {
    const { o } = this;
    const store = await o.store;
    if (!store || this.stopped) return Infinity;
    const page = await store.readPage(o.docId, this.known);
    if (this.stopped) return Infinity;
    // Synchronous from here on: what is applied is what was just read.
    if (page.ack && page.ack !== this.lastAck) {
      this.lastAck = page.ack;
      o.onAck(page.ack);
    }
    // Without a connection nothing is sent, and the check before the next handshake decides.
    const pending = page.refusals.length > 0 && o.connected() ? o.pending() : null;
    const refused = pending && refusedBefore(page.refusals, pending, o.startedAt);
    if (refused) {
      o.onRefused(refused);
      return Infinity;
    }

    const present = new Set(page.keys);
    this.known = new Set([...this.known].filter((k) => present.has(k)));
    this.waiting = new Map([...this.waiting].filter(([k]) => present.has(k)));
    const ack = page.ack ? decodeAck(page.ack) : null;
    let mine: Y.Snapshot | null = null;
    let next = Infinity;
    let blocked = false;
    for (const { key, update, local, sending, by, at } of page.rows) {
      try {
        if (!update || Y.snapshotContainsUpdate((mine ??= Y.snapshot(o.doc)), update)) {
          this.known.add(key);
          continue;
        }
        const saved = !local || (ack !== null && Y.snapshotContainsUpdate(ack, update));
        if (saved && o.connected()) continue; // on its way from the server
        // The server's text with refused edits in it that it may have lost since: only the server
        // can give it (as in `DocPersistence.restore`).
        if (saved && refusedBefore(page.refusals, update, at, ack)) continue;
        if (!saved) {
          if (!o.mayTake()) continue;
          if (refusedBefore(page.refusals, update, o.startedAt)) {
            this.known.add(key);
            continue;
          }
          const since = this.waiting.get(key) ?? performance.now();
          this.waiting.set(key, since);
          const left = since + ADOPT_AFTER_MS - performance.now();
          if (sending && left > 0) {
            next = Math.min(next, Math.ceil(left)); // however often it is looked at meanwhile
            continue;
          }
        }
        if (!standsOn(o.doc, update)) {
          blocked = true; // what it builds on isn't here yet
          continue;
        }
        if (!saved) o.onTaken(update, by);
        Y.applyUpdate(o.doc, update, LOCAL_RESTORE_ORIGIN);
        if (saved) o.onSaved?.(update);
        mine = null;
        this.known.add(key);
      } catch (e) {
        this.known.add(key); // not an update: the next restore deals with it
        o.onError?.(new LocalStoreError('corrupt', 'unreadable stored row', e), 'other-tabs');
      }
      if (this.stopped) return Infinity;
    }
    return blocked ? Math.min(next, this.backOff()) : next;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.channel?.close();
    this.letGo();
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.onVisible);
  }
}
