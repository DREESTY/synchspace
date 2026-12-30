import * as Y from 'yjs';
import { LocalStoreError, toLocalStoreError, type LocalStoreErrorKind } from './idb';
import { contains, editsOf, type RefusalReason, union } from './refused';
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

/**
 * Whether unsaved changes may be sent: `null`, they were never refused; a reason, they were;
 * `unknown`, that could not be read, so they must not be sent.
 */
export type RefusalCheck = RefusalReason | 'unknown' | null;

/** Reading the record of refused changes may take this long before it counts as unreadable. */
export const REFUSAL_CHECK_TIMEOUT_MS = 3_000;

type Queued = { update: Uint8Array; local: boolean };

/** What became of a page's unsaved changes when the server refused them (Phase 6 M4). */
export type Kept =
  /** Set aside on this device for their owner (now, or when they were refused before). */
  | 'stored'
  /** There were none: only the copy was deleted. */
  | 'none'
  /** This device could not keep them: they exist only in this tab. */
  | 'failed';

/**
 * Pages of this tab whose copy is being put away: a page reopened at once must not read the copy
 * before that is done, or it would send what was just refused.
 */
const puttingAway = new Map<string, Promise<unknown>>();

export type DocPersistenceOptions = {
  docId: string;
  workspaceId: string;
  /** Whose page it is, and its title, stored with the copy to recognise it by. */
  userId?: string;
  title?: string | null;
  /** The user's store, or null when there is none (then the page behaves as before Phase 6). */
  store: Promise<LocalUserStore | null>;
  /** The user's store opened again, to read what was refused once `store` has been closed. */
  reopen?: () => Promise<LocalUserStore | null>;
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
    await puttingAway.get(this.pageKey);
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
      await store.appendUpdate(
        this.opts.docId,
        this.opts.workspaceId,
        update,
        local,
        this.opts.title,
      );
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
          this.opts.title,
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

  /** The server will never take this page's changes (too large, content rules, view only). */
  setAside(reason: RefusalReason = 'invalid-content', pending?: Uint8Array | null): Promise<Kept> {
    return this.putAway(reason, pending ?? null, true);
  }

  /** Access to the page ended (revoked, deleted, not found). */
  forget(reason: RefusalReason = 'access-revoked', pending?: Uint8Array | null): Promise<Kept> {
    return this.putAway(reason, pending ?? null, false);
  }

  /**
   * Stops storing, deletes the page's copy and sets the user's own unsaved changes aside: the
   * stored ones, the ones still queued here and `pending` (what the session knows is unsaved).
   * They are never deleted silently and never sent again (plan §3.5, M4).
   */
  private putAway(
    reason: RefusalReason,
    pending: Uint8Array | null,
    stillThere: boolean,
  ): Promise<Kept> {
    // At once: the document may be destroyed, and more typed, while the store is busy.
    this.storeMode = 'off';
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const page = Y.encodeStateAsUpdate(this.doc);
    const work = this.refuse(reason, pending, page, stillThere).finally(() => {
      if (puttingAway.get(this.pageKey) === work) puttingAway.delete(this.pageKey);
    });
    puttingAway.set(this.pageKey, work);
    return work;
  }

  private async refuse(
    reason: RefusalReason,
    pending: Uint8Array | null,
    page: Uint8Array,
    stillThere: boolean,
  ): Promise<Kept> {
    // The store itself, not `this.store`: the page may have closed before the store was open.
    const store = await this.opts.store.catch(() => null);
    this.storeMode = 'off';
    while (this.writing) await new Promise<void>((r) => this.idle.push(r));
    const queued = this.queue.filter((q) => q.local).map((q) => q.update);
    this.queue = [];
    this.unstoredLocal = 0;
    const own = [...queued, ...(pending ? [pending] : [])];
    let kept: Kept = own.length > 0 ? 'failed' : 'none';
    if (store) {
      const { docId, workspaceId, title } = this.opts;
      try {
        const outcome = await store.refuse(docId, {
          reason,
          workspaceId,
          title: title ?? null,
          pending: own.length > 0 ? Y.mergeUpdates(own) : null,
          page,
          onlyPending: stillThere && pending !== null,
        });
        kept = outcome === 'none' ? 'none' : 'stored';
      } catch (e) {
        this.report(e, 'refuse');
        // The copy could not be sorted into what is the user's and what isn't: keep it whole
        // rather than leave it to be sent again.
        try {
          if ((await store.setAside(docId, reason)) && own.length === 0) kept = 'stored';
        } catch (e2) {
          this.report(e2, 'set-aside');
        }
      }
    }
    this.opts.onChange();
    return kept;
  }

  /**
   * None of these changes ever reached this device's storage, nor can any more: they are all
   * still queued here, and the store is gone. Anything less certain is false.
   */
  neverStored(update: Uint8Array): boolean {
    if (this.writing || (this.store && !this.store.closed)) return false;
    try {
      const queued = this.queue.filter((q) => q.local).map((q) => editsOf(q.update));
      return contains(union(queued), editsOf(update));
    } catch {
      return false;
    }
  }

  /**
   * Whether these unsaved changes were refused before, in any tab. `onlyHere`: no other tab can
   * have had them if this store never opened here, as they were made in this session, or in an
   * earlier one that never stored them.
   */
  async refusedBefore(
    pending: Uint8Array,
    since: number,
    onlyHere: boolean,
  ): Promise<RefusalCheck> {
    const store = this.store;
    if (!store) {
      // This device stores nothing, so it has no record either.
      if (this.storeMode === 'off') return null;
      // Not open (yet): nothing was restored from it and nothing written to it, so no other tab
      // can have had changes that exist only here. Those needn't wait for a store that may never open;
      // changes an earlier session may have stored must.
      return onlyHere ? null : 'unknown';
    }
    const read = async (): Promise<RefusalCheck> => {
      let from: LocalUserStore | null = store;
      if (store.closed) from = (await this.opts.reopen?.()) ?? null;
      return from ? from.refusedBefore(this.opts.docId, pending, since) : 'unknown';
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<RefusalCheck>((resolve) => {
      timer = setTimeout(() => resolve('unknown'), REFUSAL_CHECK_TIMEOUT_MS);
    });
    try {
      return await Promise.race([read(), late]);
    } catch (e) {
      this.report(e, 'refused-before');
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  }

  private get pageKey(): string {
    return `${this.opts.userId ?? ''}/${this.opts.docId}`;
  }

  /** Stops listening. Writes already started finish; nothing queued after this is stored. */
  destroy(): void {
    this.destroyed = true;
    this.doc.off('update', this.onUpdate);
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
