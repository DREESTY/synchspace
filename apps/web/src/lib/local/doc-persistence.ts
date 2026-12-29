import * as Y from 'yjs';
import { LocalStoreError, toLocalStoreError, type LocalStoreErrorKind } from './idb';
import type { LocalUserStore } from './user-store';

/** The origin of updates restored from this device's store (never stored again, never "new"). */
export const LOCAL_RESTORE_ORIGIN = Symbol('syncspace:local-restore');

/** Merge a page's stored rows once this many have accumulated (one transaction, M0). */
export const COMPACT_AFTER_ROWS = 200;
/** Retry a failed local write after this long (quota freed, a transient error). */
export const RETRY_FAILED_WRITE_MS = 5_000;

/**
 * Where this page's local copy stands:
 * - `off`: nothing is stored on this device (no IndexedDB, no store for this user);
 * - `opening`: the store is being opened and the page's copy read;
 * - `active`: changes are being stored;
 * - `failed`: a write failed (`error` says why); changes not stored are retried and stay in
 *   memory meanwhile.
 */
export type LocalMode = 'off' | 'opening' | 'active' | 'failed';

export type RestoreResult = {
  /** Something was stored for this page and has been applied to the document. */
  restored: boolean;
  /** Changes made on this device that the last acknowledgement stored here does not contain. */
  unacknowledged: Uint8Array[];
  /** Stored rows that could not be read (skipped). */
  corruptRows: number;
};

type Queued = { update: Uint8Array; local: boolean };

export type DocPersistenceOptions = {
  docId: string;
  workspaceId: string;
  /** The user's store, or null when there is none (then the page behaves as before Phase 6). */
  store: Promise<LocalUserStore | null>;
  /** The provider: updates it applies are the server's, not changes made here. */
  remoteOrigin: unknown;
  onChange: () => void;
  onError?: (error: LocalStoreError, operation: string) => void;
  now?: () => number;
};

function decodeSnapshot(ack: string | null): Y.Snapshot | null {
  if (!ack) return null;
  try {
    const bin = atob(ack);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return Y.decodeSnapshot(out);
  } catch {
    return null;
  }
}

/**
 * Keeps one open page's Yjs document on this device (Phase 6 M2).
 *
 * - Every update is queued at once (also before the store is open) and appended in order; while
 *   a write is in flight the next ones are merged into one write. A change counts as stored
 *   only once its transaction committed.
 * - A failed write is reported (`failed`, with the error kind) and its updates are kept in
 *   memory and retried: nothing is ever treated as stored that wasn't.
 * - `restore()` applies the stored copy with {@link LOCAL_RESTORE_ORIGIN} and says which of this
 *   device's changes the stored acknowledgement doesn't contain, for the save tracker.
 * - Acknowledgements are recorded with the page (latest wins), which keeps `unsynced` exact.
 */
export class DocPersistence {
  private store: LocalUserStore | null = null;
  private storeMode: LocalMode = 'opening';
  private error: LocalStoreErrorKind | null = null;
  private queue: Queued[] = [];
  /** Changes made on this device that are queued or being written (not yet stored). */
  private unstoredLocal = 0;
  private writing = false;
  /** Resolved when the write in progress ends. */
  private idle: (() => void)[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingAck: string | null = null;
  private acking = false;
  private rowsSinceCompact = 0;
  private destroyed = false;
  private final: Promise<boolean> | null = null;
  private readonly ready: Promise<void>;

  constructor(
    private readonly doc: Y.Doc,
    private readonly opts: DocPersistenceOptions,
  ) {
    doc.on('update', this.onUpdate);
    this.ready = opts.store.then(
      (s) => {
        if (this.destroyed) return;
        this.store = s;
        s?.onClosing(() => void this.finalFlush());
        this.storeMode = s ? 'active' : 'off';
        if (!s) {
          this.queue = [];
          this.unstoredLocal = 0;
        }
        this.opts.onChange();
        void this.flush(); // what was queued while the store opened
      },
      (e: unknown) => {
        // The store could not be opened at all: as without IndexedDB, but say so.
        this.store = null;
        this.storeMode = 'failed';
        this.error = this.report(e, 'open').kind;
        this.opts.onChange();
      },
    );
  }

  get mode(): LocalMode {
    return this.storeMode;
  }

  get errorKind(): LocalStoreErrorKind | null {
    return this.error;
  }

  /** Changes made here that are not yet confirmed stored on this device. */
  get unstored(): number {
    return this.unstoredLocal;
  }

  private report(e: unknown, operation: string): LocalStoreError {
    const err = toLocalStoreError(e);
    this.opts.onError?.(err, operation);
    return err;
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === LOCAL_RESTORE_ORIGIN || this.storeMode === 'off') return;
    const local = origin !== this.opts.remoteOrigin;
    this.queue.push({ update, local });
    if (local) {
      this.unstoredLocal++;
      this.opts.onChange();
    }
    void this.flush();
  };

  /**
   * Reads the page's stored copy and applies it to the document (before the provider attaches,
   * so nothing restored is sent as a new change: the sync exchange sends the server only what it
   * lacks). Never throws: a failure is reported and the page loads from the server.
   */
  async restore(canApply: () => boolean = () => true): Promise<RestoreResult> {
    const none: RestoreResult = { restored: false, unacknowledged: [], corruptRows: 0 };
    await this.ready;
    const store = this.store;
    if (!store || this.destroyed) return none;
    try {
      const loaded = await store.loadDoc(this.opts.docId);
      // Too late (the provider is attached): applying now would send it all as one change. It
      // stays stored and comes back next time.
      if (!loaded || this.destroyed || !canApply()) return none;
      if (loaded.corruptRows > 0) {
        // Part of the copy can't be read: applying the rest could show a page missing changes,
        // and compaction would stall on it. The page loads from the server; the copy is set
        // aside whole, nothing deleted (plan §4 M2).
        this.report(new LocalStoreError('corrupt', 'unreadable stored rows'), 'restore');
        await store.setAside(this.opts.docId);
        return { ...none, corruptRows: loaded.corruptRows };
      }
      if (loaded.updates.length > 0) {
        Y.transact(
          this.doc,
          () => {
            for (const u of loaded.updates) Y.applyUpdate(this.doc, u, LOCAL_RESTORE_ORIGIN);
          },
          LOCAL_RESTORE_ORIGIN,
        );
      }
      this.rowsSinceCompact = loaded.record.rows;
      const ack = decodeSnapshot(loaded.record.ack);
      const unacknowledged = loaded.localUpdates.filter((u) => {
        try {
          return !ack || !Y.snapshotContainsUpdate(ack, u);
        } catch {
          return true; // can't tell: not saved
        }
      });
      void store.touchDoc(this.opts.docId).catch((e: unknown) => this.report(e, 'touch'));
      return {
        restored: loaded.updates.length > 0,
        unacknowledged,
        corruptRows: loaded.corruptRows,
      };
    } catch (e) {
      this.report(e, 'restore');
      return none;
    }
  }

  private async flush(): Promise<void> {
    const store = this.store;
    if (this.writing || !store || this.queue.length === 0 || this.retryTimer !== undefined) return;
    this.writing = true;
    const batch = this.queue;
    this.queue = [];
    const local = batch.some((q) => q.local);
    const localCount = batch.filter((q) => q.local).length;
    try {
      const update =
        batch.length === 1 ? batch[0]!.update : Y.mergeUpdates(batch.map((q) => q.update));
      await store.appendUpdate(this.opts.docId, this.opts.workspaceId, update, local);
      this.unstoredLocal -= localCount;
      this.rowsSinceCompact++;
      if (this.storeMode === 'failed' && !this.destroyed) {
        this.storeMode = 'active';
        this.error = null;
      }
      this.opts.onChange();
    } catch (e) {
      const err = this.report(e, 'write');
      // Not stored: keep the updates (first, in order) and try again later.
      this.queue = [...batch, ...this.queue];
      if (this.storeMode !== 'off') {
        this.storeMode = 'failed';
        this.error = err.kind;
      }
      this.opts.onChange();
      if (err.kind !== 'closed' && !this.destroyed && this.storeMode !== 'off') {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.flush();
        }, RETRY_FAILED_WRITE_MS);
      }
    } finally {
      this.writing = false;
      for (const done of this.idle.splice(0)) done();
    }
    if (this.storeMode === 'active' && this.queue.length > 0) void this.flush();
    else if (this.storeMode === 'active') void this.maybeCompact();
  }

  /**
   * The session is ending and the store is about to close: starts writing everything still queued,
   * now, in one transaction (a failed write waiting for its retry included). Resolves whether
   * every change made here is stored. Idempotent.
   */
  finalFlush(): Promise<boolean> {
    this.final ??= this.flushAll();
    return this.final;
  }

  private async flushAll(): Promise<boolean> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const store = this.store;
    if (!store) return this.unstoredLocal === 0;
    const batch = this.queue;
    this.queue = [];
    if (batch.length > 0) {
      const local = batch.filter((q) => q.local).length;
      try {
        // Nothing may be awaited before this call: the store closes right after we return.
        await store.appendUpdate(
          this.opts.docId,
          this.opts.workspaceId,
          Y.mergeUpdates(batch.map((q) => q.update)),
          local > 0,
        );
        this.unstoredLocal -= local;
      } catch (e) {
        this.report(e, 'write');
        this.queue = [...batch, ...this.queue];
      }
    }
    while (this.writing) await new Promise<void>((r) => this.idle.push(r));
    return this.unstoredLocal === 0;
  }

  private async maybeCompact(): Promise<void> {
    const store = this.store;
    if (!store || this.rowsSinceCompact < COMPACT_AFTER_ROWS || this.writing) return;
    this.rowsSinceCompact = 0;
    try {
      await store.compact(this.opts.docId);
    } catch (e) {
      this.report(e, 'compact'); // nothing is lost: compaction is all or nothing
    }
  }

  /** Records a `persisted` acknowledgement with the page (the latest one wins). */
  acknowledge(snapshotBase64: string): void {
    this.pendingAck = snapshotBase64;
    void this.writeAck();
  }

  private async writeAck(): Promise<void> {
    await this.ready;
    const store = this.store;
    if (this.acking || !store || this.pendingAck === null) return;
    this.acking = true;
    const ack = this.pendingAck;
    this.pendingAck = null;
    try {
      await store.recordAck(this.opts.docId, ack);
    } catch (e) {
      this.report(e, 'acknowledge'); // the next acknowledgement tries again
    } finally {
      this.acking = false;
    }
    if (this.pendingAck !== null) void this.writeAck();
  }

  /** The server refused this page's changes for good: set its stored copy aside (6.6). */
  /**
   * The server will never take this page's changes (too large, content rules, decision 6.6): its
   * stored copy, with what is still queued, is set aside, so it is not sent again on the next
   * load; the next load starts from the server. Kept for its owner (counted by the sign-out
   * warning, retained up to 90 days). Stops storing.
   */
  async setAside(): Promise<void> {
    const store = await this.retire();
    try {
      await store?.setAside(this.opts.docId);
    } catch (e) {
      this.report(e, 'set-aside');
    }
    this.opts.onChange();
  }

  /**
   * Access to the page ended (revoked, deleted, not found): its stored copy is deleted, unless
   * it holds changes the server never acknowledged. Those are set aside instead, never deleted
   * silently and never sent again (plan §3.5; the panel to read them comes in M4). Stops storing.
   */
  async forget(): Promise<void> {
    const store = await this.retire();
    try {
      const r = await store?.deleteDoc(this.opts.docId, { discardUnsynced: false });
      if (r === 'kept-unsynced') await store?.setAside(this.opts.docId);
    } catch (e) {
      this.report(e, 'forget');
    }
    this.opts.onChange();
  }

  /** Stops storing new updates; stores what is queued (one attempt) and returns the store. */
  private async retire(): Promise<LocalUserStore | null> {
    await this.ready;
    this.storeMode = 'off';
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    while (this.writing) await new Promise<void>((r) => this.idle.push(r));
    const store = this.store;
    const batch = this.queue;
    this.queue = [];
    this.unstoredLocal = 0;
    if (store && batch.length > 0) {
      try {
        await store.appendUpdate(
          this.opts.docId,
          this.opts.workspaceId,
          Y.mergeUpdates(batch.map((q) => q.update)),
          batch.some((q) => q.local),
        );
      } catch (e) {
        this.report(e, 'write');
      }
    }
    return store;
  }

  /** Stops listening. Writes already started finish; nothing queued after this is stored. */
  destroy(): void {
    this.destroyed = true;
    this.doc.off('update', this.onUpdate);
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
