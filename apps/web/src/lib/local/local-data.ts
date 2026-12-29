import { csrfToken } from '../auth/csrf';
import {
  defaultFactory,
  deleteDatabase,
  listDatabases,
  LocalStoreError,
  toLocalStoreError,
} from './idb';
import { heldEdits, type HeldEdits } from './held-edits';
import { tabSetAside, type TabSetAside } from './tab-set-aside';
import { LocalUserStore, USER_DB_PREFIX, userDbName } from './user-store';

/**
 * This tab's access to the local stores (Phase 6 M1): which user's store may be open, and what
 * happens to it at sign-out, account switch and session end.
 *
 * - At most one store is open per tab, the signed-in user's. The auth layer says who that is
 *   (`setSignedIn`) the moment it changes; a store is opened or created only for that user, and
 *   another user's is closed at once. Another user signing in, the session ending or a sign-out
 *   anywhere closes it first; nothing reads it after that.
 * - A store is created only while the session cookie exists (`ss_csrf`, removed at sign-out
 *   in every tab), re-checked inside the creating step: a late open after a sign-out, in this
 *   tab or another, cannot recreate a deleted store. Every open/close bumps a generation, so an
 *   open still in flight when the user changes is closed and never handed out.
 * - Sign-out deletes the user's store. When it holds unsynced changes it is deleted only if the
 *   user confirmed that (`discardUnsynced`); otherwise it is kept, closed, for its owner.
 * - Other users' stores are deleted after 30 days unopened (decision 6.5), but never while they
 *   hold unsynced changes: only their owner can decide that (owner, 2026-12-23). Only their state
 *   and per-page `unsynced` flags are read.
 * - Errors are reported to `onError` and to the caller; none of them deletes anything.
 */

const DAY = 86_400_000;
export const RETAIN_UNOPENED_MS = 30 * DAY;

export type SignOutOutcome =
  /** Nothing was stored for this user. */
  | 'none'
  | 'deleted'
  /** Deletion started but another tab has not let go yet; it finishes later (marked). */
  | 'deleting'
  /** Unsynced changes and no confirmation to discard them: kept, closed. */
  | 'kept-unsynced'
  /** The store could not be read: kept, closed, error reported. */
  | 'failed';

export type LocalDataDeps = {
  factory: () => IDBFactory | null;
  now: () => number;
  /** True while this browser holds a session (the readable `ss_csrf` cookie exists). */
  sessionPresent: () => boolean;
  /** How long sign-out waits for other tabs to release the store before reporting `deleting`. */
  deleteWaitMs?: number;
  onError?: (error: LocalStoreError, operation: string) => void;
  /** Edits kept in memory when their session ended (stored when their user's store opens). */
  held?: HeldEdits;
  /** Refused edits this device could not store (counted before a sign-out). */
  tab?: TabSetAside;
};

type Current = {
  userId: string;
  gen: number;
  promise: Promise<LocalUserStore | null>;
  /** Set once opened, so `close()` can close it synchronously. */
  store?: LocalUserStore | null;
};

export class LocalData {
  private generation = 0;
  private current: Current | null = null;
  /** Who is signed in in this tab, as the auth layer last said; null: no one. */
  private signedIn: string | null = null;

  constructor(private readonly deps: LocalDataDeps) {}

  /** False where the browser offers no IndexedDB: the app keeps today's in-tab behaviour. */
  get available(): boolean {
    return this.deps.factory() !== null;
  }

  /**
   * Who is signed in in this tab (null: no one). Set by the auth layer synchronously when it
   * changes, before anything of the new user renders. Another user's store is closed at once.
   */
  setSignedIn(userId: string | null): void {
    if (userId === this.signedIn) return;
    this.signedIn = userId;
    if (this.current && this.current.userId !== userId) this.close();
  }

  /** The user whose store this tab has open or is opening, if any. */
  get currentUserId(): string | null {
    return this.current?.userId ?? null;
  }

  private report(e: unknown, operation: string): LocalStoreError {
    const err = toLocalStoreError(e);
    this.deps.onError?.(err, operation);
    return err;
  }

  /**
   * The signed-in user's store, opened once per tab. `create`: whether to create it when it
   * doesn't exist (only for the authenticated user, and only while the session cookie exists).
   * Resolves null when there is none and it may not be created, or IndexedDB is unavailable.
   * Rejects (`closed`) for anyone but the signed-in user: one user's store is never opened while
   * another is signed in (plan §4 M1).
   */
  storeFor(userId: string, opts: { create: boolean }): Promise<LocalUserStore | null> {
    const factory = this.deps.factory();
    if (!factory) return Promise.resolve(null);
    if (userId !== this.signedIn) {
      const refused = new LocalStoreError('closed', 'not the signed-in user');
      this.report(refused, 'open');
      return Promise.reject(refused);
    }
    const cur = this.current;
    if (cur && cur.userId === userId) {
      return cur.promise.then((s) => {
        if (s && !s.closed) return s;
        if (this.current === cur) this.current = null;
        return s || opts.create ? this.storeFor(userId, opts) : null;
      });
    }
    this.close();
    const gen = ++this.generation;
    const promise = this.openFor(factory, userId, opts.create, gen);
    const entry: Current = { userId, gen, promise };
    this.current = entry;
    promise.then(
      (s) => {
        entry.store = s;
      },
      () => {},
    );
    promise.catch((e: unknown) => {
      if (this.current === entry) this.current = null;
      this.report(e, 'open');
    });
    return promise;
  }

  private async openFor(
    factory: IDBFactory,
    userId: string,
    create: boolean,
    gen: number,
  ): Promise<LocalUserStore | null> {
    const open = () =>
      LocalUserStore.open({
        factory,
        userId,
        now: this.deps.now,
        create: () =>
          create &&
          gen === this.generation &&
          this.signedIn === userId &&
          this.deps.sessionPresent(),
        onClosed: () => {
          if (this.current?.gen === gen) this.current = null;
        },
      });
    let store = await open();
    if (store && !(await store.markOpened())) {
      // A sign-out began deleting this store and did not finish: finish it, never reuse it.
      store.close();
      await deleteDatabase(factory, userDbName(userId));
      store = gen === this.generation ? await open() : null;
      await store?.markOpened();
    }
    if (!store) return null;
    if (gen !== this.generation) {
      store.close();
      return null;
    }
    try {
      await this.deps.held?.storeInto(store);
    } catch (e) {
      this.report(e, 'store-held'); // still held in memory
    }
    if (gen !== this.generation) {
      store.close();
      return null;
    }
    return store;
  }

  /** Closes this tab's store (user changed, session ended, sign-out elsewhere). Idempotent. */
  close(): void {
    this.generation++;
    const cur = this.current;
    this.current = null;
    if (!cur) return;
    cur.store?.close(); // at once: no write from this tab after this line
    void cur.promise.then((s) => s?.close()).catch(() => {});
  }

  /** Pages of this user with changes the server has not acknowledged; null if unknown. */
  async unsyncedPages(userId: string): Promise<number | null> {
    const inTab = this.deps.tab?.list(userId).length ?? 0;
    const factory = this.deps.factory();
    if (!factory) return inTab;
    let store: LocalUserStore | null = null;
    try {
      store = await LocalUserStore.open({
        factory,
        userId,
        now: this.deps.now,
        create: () => false,
      });
      return inTab + (store ? await store.unsyncedCount() : 0);
    } catch (e) {
      this.report(e, 'count');
      return null;
    } finally {
      store?.close();
    }
  }

  /**
   * Ends this user's local data at sign-out. Closes the store in this tab at once (other tabs
   * close theirs when the deletion reaches them), then deletes it unless it holds unsynced
   * changes the user did not agree to discard. Idempotent.
   */
  async signOut(userId: string, opts: { discardUnsynced: boolean }): Promise<SignOutOutcome> {
    this.close();
    const factory = this.deps.factory();
    if (!factory) return 'none';
    let store: LocalUserStore | null = null;
    try {
      store = await LocalUserStore.open({
        factory,
        userId,
        now: this.deps.now,
        create: () => false,
      });
      if (!store) return 'none';
      const marked = await store.markDeleting({ discardUnsynced: opts.discardUnsynced });
      if (marked === 'unsynced') return 'kept-unsynced';
    } catch (e) {
      this.report(e, 'sign-out');
      return 'failed';
    } finally {
      store?.close();
    }
    return this.deleteMarked(factory, userId);
  }

  private async deleteMarked(factory: IDBFactory, userId: string): Promise<'deleted' | 'deleting'> {
    const done = deleteDatabase(factory, userDbName(userId)).then(
      () => 'deleted' as const,
      (e: unknown) => {
        // Marked as deleting: the next open or sweep finishes it.
        this.report(e, 'delete');
        return 'deleting' as const;
      },
    );
    const wait = this.deps.deleteWaitMs ?? 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'deleting'>((r) => {
      timer = setTimeout(() => r('deleting'), wait);
    });
    try {
      return await Promise.race([done, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Deletes stores that must go (decision 6.5): unfinished sign-out deletions, and other users'
   * stores unopened for 30 days without unsynced changes. Needs
   * `indexedDB.databases()`; without it nothing is swept. Resolves with the user ids deleted.
   */
  async sweep(currentUserId: string | null): Promise<string[]> {
    const factory = this.deps.factory();
    if (!factory) return [];
    let names: string[] | null;
    try {
      names = await listDatabases(factory);
    } catch (e) {
      this.report(e, 'sweep');
      return [];
    }
    if (!names) return [];
    const now = this.deps.now();
    const deleted: string[] = [];
    for (const name of names) {
      if (!name.startsWith(USER_DB_PREFIX)) continue;
      const userId = name.slice(USER_DB_PREFIX.length);
      if (userId === currentUserId) continue; // its own open finishes a pending deletion
      let store: LocalUserStore | null = null;
      let remove = false;
      try {
        store = await LocalUserStore.open({
          factory,
          userId,
          now: this.deps.now,
          create: () => false,
        });
        if (!store) continue;
        // Decided and marked in one transaction: its owner may be signing in in another tab.
        const marked = await store.markDeleting({
          discardUnsynced: false,
          unopenedSince: now - RETAIN_UNOPENED_MS - 1,
        });
        remove = marked === 'marked';
      } catch (e) {
        this.report(e, 'sweep');
      } finally {
        store?.close();
      }
      if (!remove) continue;
      try {
        await deleteDatabase(factory, name);
        deleted.push(userId);
      } catch (e) {
        this.report(e, 'sweep');
      }
    }
    return deleted;
  }
}

/** The app's instance: the page's IndexedDB, the session cookie as the creation guard. */
export const localData = new LocalData({
  factory: defaultFactory,
  now: () => Date.now(),
  sessionPresent: () => csrfToken() !== null,
  held: heldEdits,
  tab: tabSetAside,
  onError: (e, operation) => {
    // Kind and operation only: never content, ids or titles.
    console.warn(`local store: ${operation} failed (${e.kind})`);
  },
});
