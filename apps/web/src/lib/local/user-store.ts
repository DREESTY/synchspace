import * as Y from 'yjs';
import { LocalStoreError, openDatabase, runTransaction, toLocalStoreError } from './idb';

/**
 * One user's local copy of the pages they opened (Phase 6 M1): Yjs updates, per-page metadata
 * and the server's last acknowledgement. One IndexedDB database per user, never shared:
 *
 * - The database is named after the user and holds an `owner` record written when it was
 *   created. Every open checks that record against the user asking, so isolation does not rest
 *   on the name, or on filtering, alone.
 * - It is created only when `create()` allows it, checked inside the creation step itself: a
 *   late open after sign-out cannot bring a deleted store back.
 * - Writes that make a change count as stored use `durability: 'strict'` and resolve only after
 *   the transaction commits (M0). An update and its page record change in one transaction.
 * - Nothing in here deletes a page's unsynced changes unless the caller says so explicitly.
 */

export const USER_DB_PREFIX = 'syncspace-local:';
export const userDbName = (userId: string) => `${USER_DB_PREFIX}${userId}`;

export type DocState = 'active' | 'quarantined';

export type DocRecord = {
  docId: string;
  workspaceId: string;
  /** The server's last `persisted` acknowledgement for this page (base64 Yjs v1 snapshot). */
  ack: string | null;
  ackAt: number | null;
  /**
   * Some change made on this device is not contained in `ack`. Set in the same transaction as
   * the change, cleared only by an acknowledgement checked against every stored local change.
   */
  unsynced: boolean;
  rows: number;
  bytes: number;
  createdAt: number;
  updatedAt: number;
  openedAt: number;
  state: DocState;
};

type UpdateRow = { docId: string; update: Uint8Array; local: boolean; at: number };
type OwnerRow = { key: 'owner'; userId: string; createdAt: number };
/** When the store was last opened (retention, 6.5) and whether a sign-out began deleting it. */
type StateRow = { key: 'state'; lastOpenedAt: number; deleting: boolean };
export type StoreState = { lastOpenedAt: number; deleting: boolean };

export type LoadedDoc = {
  record: DocRecord;
  /** Every stored update of the page, in order. */
  updates: Uint8Array[];
  /** The ones made on this device (a subset of `updates`): what may still need the server. */
  localUpdates: Uint8Array[];
  /** Rows that could not be read back as updates (skipped, reported). */
  corruptRows: number;
};

/** Schema steps, in order: index i upgrades version i to i + 1. Never edit a released step. */
export type Migration = (db: IDBDatabase, tx: IDBTransaction) => void;

export const USER_DB_MIGRATIONS: readonly Migration[] = [
  // v1 (Phase 6 M1)
  (db) => {
    db.createObjectStore('meta', { keyPath: 'key' });
    db.createObjectStore('docs', { keyPath: 'docId' });
    db.createObjectStore('updates', { autoIncrement: true }).createIndex('doc', 'docId');
  },
];

const STRICT = { durability: 'strict' } as const;

class NotCreated extends Error {}

/** Copies stored bytes into this realm's Uint8Array (M0 finding); null if they aren't bytes. */
function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === '[object Uint8Array]') {
    const view = v as Uint8Array;
    return new Uint8Array(view);
  }
  return null;
}

function decodeAck(ack: string): Y.Snapshot | null {
  try {
    const bin = atob(ack);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return Y.decodeSnapshot(out);
  } catch {
    return null;
  }
}

/** True when `ack` contains every local change among `rows` (an unreadable row counts as not). */
function covers(ack: Y.Snapshot | null, rows: UpdateRow[]): boolean {
  for (const r of rows) {
    if (!r.local) continue;
    const u = bytesOf(r.update);
    if (!ack || !u) return false;
    try {
      if (!Y.snapshotContainsUpdate(ack, u)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export type OpenUserStoreOptions = {
  factory: IDBFactory;
  userId: string;
  /** Asked only when the database does not exist yet; false (or throwing) refuses to create it. */
  create: () => boolean;
  now?: () => number;
  migrations?: readonly Migration[];
  /** The connection was closed from outside (another tab deleted or upgraded it, site data cleared). */
  onClosed?: () => void;
};

export class LocalUserStore {
  private isClosed = false;
  private readonly closing = new Set<() => void>();

  private constructor(
    private readonly db: IDBDatabase,
    readonly userId: string,
    private readonly now: () => number,
  ) {}

  /**
   * Opens this user's store, or resolves null when it does not exist and may not be created.
   * Rejects with `corrupt` if the database belongs to someone else, `version` if it is newer than
   * this code, `unavailable`/`unknown` for anything else. Never deletes anything.
   */
  static async open(opts: OpenUserStoreOptions): Promise<LocalUserStore | null> {
    const migrations = opts.migrations ?? USER_DB_MIGRATIONS;
    const now = opts.now ?? Date.now;
    let store: LocalUserStore | null = null;
    let db: IDBDatabase;
    try {
      db = await openDatabase(opts.factory, userDbName(opts.userId), migrations.length, {
        upgrade: (database, oldVersion, tx) => {
          if (oldVersion === 0) {
            let allowed = false;
            try {
              allowed = opts.create();
            } catch {
              allowed = false;
            }
            // Aborting the creating upgrade leaves no database behind.
            if (!allowed) throw new NotCreated();
          }
          for (let v = oldVersion; v < migrations.length; v++) migrations[v]!(database, tx);
          if (oldVersion === 0) {
            const at = now();
            tx.objectStore('meta').put({
              key: 'owner',
              userId: opts.userId,
              createdAt: at,
            } satisfies OwnerRow);
            tx.objectStore('meta').put({
              key: 'state',
              lastOpenedAt: at,
              deleting: false,
            } satisfies StateRow);
          }
        },
        onVersionChange: () => {
          if (store) store.isClosed = true;
          opts.onClosed?.();
        },
        onUnexpectedClose: () => {
          if (store) store.isClosed = true;
          opts.onClosed?.();
        },
      });
    } catch (e) {
      if (e instanceof LocalStoreError && e.cause instanceof NotCreated) return null;
      throw e;
    }
    let owner: OwnerRow | undefined;
    try {
      owner = await runTransaction(db, 'meta', 'readonly', (tx) => {
        const r = tx.objectStore('meta').get('owner');
        return () => r.result as OwnerRow | undefined;
      });
    } catch (e) {
      db.close();
      throw toLocalStoreError(e);
    }
    if (!owner || owner.userId !== opts.userId) {
      db.close();
      throw new LocalStoreError('corrupt', 'local store does not belong to this user');
    }
    store = new LocalUserStore(db, opts.userId, now);
    return store;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Runs `listener` when this tab closes the store, just before: writes it starts synchronously
   * are part of the connection and still commit. Not called when the browser or another tab
   * closed it (nothing can be written then).
   */
  onClosing(listener: () => void): () => void {
    this.closing.add(listener);
    return () => this.closing.delete(listener);
  }

  close(): void {
    if (this.isClosed) return;
    for (const l of [...this.closing]) l();
    this.closing.clear();
    this.isClosed = true;
    this.db.close();
  }

  private guard() {
    if (this.isClosed) throw new LocalStoreError('closed', 'local store is closed');
  }

  /**
   * Appends one Yjs update and updates the page's record, in one strict transaction. Resolves
   * only once both are committed; rejects (nothing written) otherwise. `local`: made on this
   * device, so not saved until an acknowledgement contains it.
   */
  async appendUpdate(
    docId: string,
    workspaceId: string,
    update: Uint8Array,
    local: boolean,
  ): Promise<void> {
    this.guard();
    const at = this.now();
    await runTransaction(
      this.db,
      ['docs', 'updates'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        tx.objectStore('updates').add({ docId, update, local, at } satisfies UpdateRow);
        const req = docs.get(docId);
        req.onsuccess = guard(() => {
          const prev = req.result as DocRecord | undefined;
          docs.put({
            docId,
            workspaceId: prev?.workspaceId ?? workspaceId,
            ack: prev?.ack ?? null,
            ackAt: prev?.ackAt ?? null,
            unsynced: (prev?.unsynced ?? false) || local,
            rows: (prev?.rows ?? 0) + 1,
            bytes: (prev?.bytes ?? 0) + update.byteLength,
            createdAt: prev?.createdAt ?? at,
            updatedAt: at,
            openedAt: prev?.openedAt ?? at,
            state: prev?.state ?? 'active',
          } satisfies DocRecord);
        });
        return () => undefined;
      },
      STRICT,
    );
  }

  /** The page's stored record and updates, or null when nothing is stored for it. */
  async loadDoc(docId: string): Promise<LoadedDoc | null> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates'], 'readonly', (tx) => {
      const rec = tx.objectStore('docs').get(docId);
      const rows = tx.objectStore('updates').index('doc').getAll(docId);
      return () => {
        const record = rec.result as DocRecord | undefined;
        if (!record) return null;
        const updates: Uint8Array[] = [];
        const localUpdates: Uint8Array[] = [];
        let corruptRows = 0;
        for (const r of rows.result as UpdateRow[]) {
          const u = bytesOf(r?.update);
          if (!u) {
            corruptRows++;
            continue;
          }
          updates.push(u);
          if (r.local) localUpdates.push(u);
        }
        return { record, updates, localUpdates, corruptRows };
      };
    });
  }

  /**
   * Records the server's acknowledgement for a page and recomputes `unsynced` against every
   * stored local change, in one transaction (an update appended meanwhile is either seen here or
   * written after, setting `unsynced` again). A malformed acknowledgement changes nothing.
   * Resolves with whether local changes remain unsynced.
   */
  async recordAck(docId: string, ack: string): Promise<{ unsynced: boolean } | null> {
    this.guard();
    const snapshot = decodeAck(ack);
    if (!snapshot) return null;
    const at = this.now();
    return runTransaction(
      this.db,
      ['docs', 'updates'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        const rec = docs.get(docId);
        const rows = tx.objectStore('updates').index('doc').getAll(docId);
        let result: { unsynced: boolean } | null = null;
        rows.onsuccess = guard(() => {
          const record = rec.result as DocRecord | undefined;
          if (!record) return;
          const unsynced = !covers(snapshot, rows.result as UpdateRow[]);
          docs.put({ ...record, ack, ackAt: at, unsynced } satisfies DocRecord);
          result = { unsynced };
        });
        return () => result;
      },
      STRICT,
    );
  }

  /** The store's own state record (a store without one counts as opened when created). */
  async readState(): Promise<StoreState> {
    this.guard();
    return runTransaction(this.db, 'meta', 'readonly', (tx) => {
      const r = tx.objectStore('meta').get('state');
      const o = tx.objectStore('meta').get('owner');
      return () => {
        const st = r.result as StateRow | undefined;
        const owner = o.result as OwnerRow | undefined;
        return {
          lastOpenedAt: st?.lastOpenedAt ?? owner?.createdAt ?? 0,
          deleting: st?.deleting ?? false,
        };
      };
    });
  }

  /** Records that its user opened the store now. */
  async markOpened(): Promise<void> {
    await this.writeState({ lastOpenedAt: this.now(), deleting: false });
  }

  /**
   * Marks the store as being deleted, before the deletion starts: if the deletion does not
   * finish (tab closed, another tab blocking it), the next open finishes it instead of using it.
   */
  async markDeleting(): Promise<void> {
    const st = await this.readState();
    await this.writeState({ ...st, deleting: true });
  }

  private async writeState(st: StoreState): Promise<void> {
    this.guard();
    await runTransaction(
      this.db,
      'meta',
      'readwrite',
      (tx) => {
        tx.objectStore('meta').put({ key: 'state', ...st } satisfies StateRow);
        return () => undefined;
      },
      STRICT,
    );
  }

  /** Records that the page was opened now (retention and listing order). */
  async touchDoc(docId: string): Promise<void> {
    this.guard();
    const at = this.now();
    await runTransaction(this.db, 'docs', 'readwrite', (tx, guard) => {
      const docs = tx.objectStore('docs');
      const req = docs.get(docId);
      req.onsuccess = guard(() => {
        const prev = req.result as DocRecord | undefined;
        if (prev) docs.put({ ...prev, openedAt: at } satisfies DocRecord);
      });
      return () => undefined;
    });
  }

  /**
   * Replaces the page's stored rows by one merged update, in one transaction that deletes
   * exactly the rows it read (M0). Resolves with how many rows were merged (0: nothing to do).
   * A row that cannot be read stops the compaction: nothing is changed.
   */
  async compact(docId: string): Promise<number> {
    this.guard();
    const at = this.now();
    return runTransaction(
      this.db,
      ['docs', 'updates'],
      'readwrite',
      (tx, guard) => {
        const updates = tx.objectStore('updates');
        const docs = tx.objectStore('docs');
        // Requests complete in the order issued: the record first, so it is ready below.
        const rec = docs.get(docId);
        const keys = updates.index('doc').getAllKeys(docId);
        const rows = updates.index('doc').getAll(docId);
        let merged = 0;
        rows.onsuccess = guard(() => {
          const list = rows.result as UpdateRow[];
          if (list.length < 2) return;
          const bytes = list.map((r) => bytesOf(r?.update));
          if (bytes.some((b) => b === null)) return;
          const update = Y.mergeUpdates(bytes as Uint8Array[]);
          updates.add({
            docId,
            update,
            local: list.some((r) => r.local),
            at,
          } satisfies UpdateRow);
          for (const k of keys.result) updates.delete(k);
          const record = rec.result as DocRecord | undefined;
          if (record)
            docs.put({ ...record, rows: 1, bytes: update.byteLength } satisfies DocRecord);
          merged = list.length;
        });
        return () => merged;
      },
      STRICT,
    );
  }

  /**
   * Deletes a page's local copy. A page with unsynced changes is kept unless `discardUnsynced`
   * (an explicit decision: the user confirmed, or the server refused the changes for good).
   * Idempotent: a page with nothing stored counts as deleted.
   */
  async deleteDoc(
    docId: string,
    opts: { discardUnsynced: boolean },
  ): Promise<'deleted' | 'kept-unsynced'> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates'], 'readwrite', (tx, guard) => {
      const docs = tx.objectStore('docs');
      const updates = tx.objectStore('updates');
      const rec = docs.get(docId);
      const keys = updates.index('doc').getAllKeys(docId);
      let outcome: 'deleted' | 'kept-unsynced' = 'deleted';
      keys.onsuccess = guard(() => {
        const record = rec.result as DocRecord | undefined;
        if (record?.unsynced && !opts.discardUnsynced) {
          outcome = 'kept-unsynced';
          return;
        }
        for (const k of keys.result) updates.delete(k);
        docs.delete(docId);
      });
      return () => outcome;
    });
  }

  /**
   * Sets a page's stored copy aside (decision 6.6): the server refused its changes for good (too
   * large, content rules, view only). Its rows move under a separate id in one transaction, so
   * the page loads from the server next time and they are never sent again; they stay on this
   * device, counted as unsynced, until the user's sign-out (M4 shows them for copying).
   * Resolves with the id they were kept under, or null when nothing was stored.
   */
  async setAside(docId: string): Promise<string | null> {
    this.guard();
    const at = this.now();
    const asideId = `${docId}#set-aside:${at}`;
    return runTransaction(
      this.db,
      ['docs', 'updates'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        const updates = tx.objectStore('updates');
        const rec = docs.get(docId);
        const keys = updates.index('doc').getAllKeys(docId);
        const rows = updates.index('doc').getAll(docId);
        let kept: string | null = null;
        rows.onsuccess = guard(() => {
          const record = rec.result as DocRecord | undefined;
          if (!record) return;
          const list = rows.result as UpdateRow[];
          keys.result.forEach((k, i) => updates.put({ ...list[i]!, docId: asideId }, k));
          docs.put({
            ...record,
            docId: asideId,
            state: 'quarantined',
            unsynced: true,
            updatedAt: at,
          });
          docs.delete(docId);
          kept = asideId;
        });
        return () => kept;
      },
      STRICT,
    );
  }

  async listDocs(): Promise<DocRecord[]> {
    this.guard();
    return runTransaction(this.db, 'docs', 'readonly', (tx) => {
      const r = tx.objectStore('docs').getAll();
      return () => r.result as DocRecord[];
    });
  }

  /** How many pages hold changes the server has not acknowledged. */
  async unsyncedCount(): Promise<number> {
    return (await this.listDocs()).filter((d) => d.unsynced).length;
  }
}
