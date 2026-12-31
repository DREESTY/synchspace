import * as Y from 'yjs';
import {
  type Guard,
  LocalStoreError,
  openDatabase,
  runTransaction,
  toLocalStoreError,
} from './idb';
import {
  contains,
  editsOf,
  isEmpty,
  overlaps,
  recover,
  refusedBefore,
  snapshotCovers,
  standsOn,
  union,
  type RecoveredContent,
  type Refusal,
  type RefusalReason,
} from './refused';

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
  /** The page's title when it was last stored, for its owner to recognise it by (M4). */
  title?: string | null;
  /** Set aside (`quarantined`) only: the page it belongs to, and why. */
  pageId?: string;
  reason?: RefusalReason;
  /**
   * Set aside only: just the user's own unsaved changes were kept. Without it the row is a whole
   * copy of the page (unreadable, or set aside before M4).
   */
  reduced?: boolean;
  /**
   * Only the user's unsaved edits, without the page they belong to (M5): the page's copy was
   * deleted while a tab still had it open. Gone once they are saved.
   */
  partial?: boolean;
};

type UpdateRow = {
  docId: string;
  update: Uint8Array;
  local: boolean;
  at: number;
  /** Written while its tab was connected: that tab is sending it to the server itself (M5). */
  sending?: boolean;
  /** The session it was made in (M5): edits of two are never sent, nor merged, together. */
  by?: string;
  /** Set aside only: what the user can read of it. */
  recovered?: RecoveredContent;
};
/** Changes of one page the server refused, remembered after their content is gone (M4). */
type RefusalRow = { key: string; refusals: Refusal[] };
const refusalKey = (docId: string) => `refused:${docId}`;
/**
 * Which copy of a page is stored: counted up each time the copy is deleted or set aside, so a tab
 * that still has the page open can't add to, or bring back, a copy that is gone (M5).
 */
type CopyRow = { key: string; epoch: number };
const copyKey = (docId: string) => `copy:${docId}`;

export type AppendOptions = {
  /** The copy this belongs to; without it, whichever is there. */
  epoch?: number | null;
  /** Just the user's own edits, not the page: written only if none of them was refused. */
  partial?: boolean;
  /** See `UpdateRow.sending`. */
  sending?: boolean;
  /** See `UpdateRow.by`. */
  by?: string;
  /** With `partial`: when the edits began at the earliest (see `refusedBefore`). */
  since?: number;
};
/** `stale`, `refused`: nothing was written. */
export type AppendResult =
  | { outcome: 'stored'; epoch: number }
  | { outcome: 'stale'; epoch: number }
  | { outcome: 'refused'; reason: RefusalReason };

/** A page as another tab finds it: one consistent view (M5). */
export type PageView = {
  ack: string | null;
  refusals: readonly Refusal[];
  keys: IDBValidKey[];
  /** The rows not asked to be skipped, in the order written; null: unreadable. */
  rows: {
    key: IDBValidKey;
    update: Uint8Array | null;
    local: boolean;
    sending: boolean;
    by: string;
    at: number;
  }[];
};

/**
 * Exactly what is stored of a page: the keys of its rows. The database numbers rows itself and
 * never uses a number twice, and what a row holds never changes. So the same keys mean the same
 * content, whatever the clock says, however large it is, and even if it was deleted and stored
 * again meanwhile.
 */
export type Revision = readonly IDBValidKey[];
const sameRevision = (a: Revision, b: Revision) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/** Something set aside, as its owner sees it. */
export type SetAsideDoc = {
  id: string;
  pageId: string;
  workspaceId: string;
  title: string | null;
  reason: RefusalReason;
  at: number;
  content: RecoveredContent;
};

export type RefuseOptions = {
  reason: RefusalReason;
  /** Unsaved changes of an open page that may not be stored yet. */
  pending?: Uint8Array | null;
  /** The open page's whole state, to read the changes in (never stored). */
  page?: Uint8Array | null;
  workspaceId: string;
  title?: string | null;
  /**
   * The page is still there, and only `pending` was refused: other unsaved edits stored for it
   * (typed in another tab) stay with its copy, to be sent, unless they build on refused ones.
   */
  onlyPending?: boolean;
  /** Do nothing if what is stored is no longer exactly this (from `listCopies`). */
  unchangedSince?: Revision;
  /** A whole copy set aside earlier, to reduce, instead of the page's own copy. */
  from?: string;
};
/**
 * - `none`: no unsaved change was there; the page's copy is deleted.
 * - `set-aside`: the copy is deleted, the unsaved changes are kept for their owner.
 * - `known`: as `none`: every unsaved change was already refused (and set aside) before.
 * - `changed`: nothing done, see `unchangedSince`.
 */
export type RefuseOutcome = 'none' | 'set-aside' | 'known' | 'changed';

/** Another tab may set the same page aside in the same millisecond. */
function newAsideId(docId: string, at: number): string {
  const random = crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36);
  return `${docId}#set-aside:${at}-${random}`;
}
export const pageOf = (r: DocRecord) => r.pageId ?? r.docId.split('#set-aside:')[0]!;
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
  /** Which copy this is, for `appendUpdate`. */
  epoch: number;
  /** The readable rows, in order, with whose they are. */
  rows: { update: Uint8Array; local: boolean; by: string; at: number }[];
  refusals: readonly Refusal[];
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

/** Records, in this transaction, that the page's copy is gone: tabs still holding it are stale. */
function endCopy(tx: IDBTransaction, docId: string, guard: Guard): void {
  const meta = tx.objectStore('meta');
  const key = copyKey(docId);
  const row = meta.get(key);
  row.onsuccess = guard(() => {
    const epoch = ((row.result as CopyRow | undefined)?.epoch ?? 0) + 1;
    meta.put({ key, epoch } satisfies CopyRow);
  });
}

/** Copies stored bytes into this realm's Uint8Array (M0 finding); null if they aren't bytes. */
function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === '[object Uint8Array]') {
    const view = v as Uint8Array;
    return new Uint8Array(view);
  }
  return null;
}

export function decodeAck(ack: string): Y.Snapshot | null {
  try {
    const bin = atob(ack);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return Y.decodeSnapshot(out);
  } catch {
    return null;
  }
}

/** The local changes among `rows` that `ack` doesn't contain (an unreadable row counts as not). */
function notCovered(ack: Y.Snapshot | null, rows: UpdateRow[]): UpdateRow[] {
  return rows.filter((r) => {
    if (!r.local) return false;
    const u = bytesOf(r.update);
    if (!ack || !u) return true;
    try {
      return !Y.snapshotContainsUpdate(ack, u);
    } catch {
      return true;
    }
  });
}

/** What of `update` the acknowledgement does not contain; all of it when that can't be told. */
function beyond(ack: Y.Snapshot | null, update: Uint8Array): Uint8Array {
  if (!ack) return update;
  try {
    return Y.diffUpdate(update, Y.encodeStateVector(ack.sv));
  } catch {
    return update;
  }
}

/** The rows of `own` that neither hold nor build on what `refused` holds; none if in doubt. */
function unrelated(all: UpdateRow[], own: UpdateRow[], refused: Uint8Array): UpdateRow[] {
  try {
    const edits = editsOf(refused);
    const others = own.filter((r) => {
      const u = bytesOf(r.update);
      return u !== null && !overlaps(edits, editsOf(u));
    });
    if (others.length === 0) return [];
    // Without the refused edits, which of the rest still stand? One session's may, another's not.
    const page = new Y.Doc();
    for (const r of all) {
      const u = own.includes(r) ? null : bytesOf(r.update);
      if (u) Y.applyUpdate(page, u);
    }
    const stands: UpdateRow[] = [];
    let left = others;
    for (let before = -1; before !== left.length;) {
      before = left.length;
      left = left.filter((r) => {
        const u = bytesOf(r.update)!;
        if (!standsOn(page, u)) return true;
        Y.applyUpdate(page, u);
        stands.push(r);
        return false;
      });
    }
    const whole = page.store.pendingStructs === null && page.store.pendingDs === null;
    page.destroy();
    return whole ? stands : [];
  } catch {
    return [];
  }
}

/** What the user wrote in a whole copy set aside: its changes the server never acknowledged. */
function readWholeCopy(record: DocRecord, rows: UpdateRow[]): RecoveredContent {
  try {
    const ack = record.ack ? decodeAck(record.ack) : null;
    const page = new Y.Doc();
    for (const r of rows) {
      const u = bytesOf(r.update);
      if (u) Y.applyUpdate(page, u);
    }
    const own = notCovered(ack, rows)
      .map((r) => bytesOf(r.update))
      .filter((u) => u !== null)
      .map((u) => beyond(ack, u));
    if (own.length > 0) return recover(page, Y.mergeUpdates(own));
  } catch {
    // unreadable: nothing can be shown
  }
  return { blocks: [], removed: false, exact: false };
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
   *
   * Other tabs are taken into account in the same transaction (M5): nothing is added to a copy
   * that is not the caller's any more (`stale`), nor to a store being deleted (`closed`): that
   * was decided without this change, which would be lost with it.
   */
  async appendUpdate(
    docId: string,
    workspaceId: string,
    update: Uint8Array,
    local: boolean,
    title?: string | null,
    opts: AppendOptions = {},
  ): Promise<AppendResult> {
    this.guard();
    const at = this.now();
    return runTransaction(
      this.db,
      ['docs', 'updates', 'meta'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        const meta = tx.objectStore('meta');
        const state = meta.get('state');
        const copy = meta.get(copyKey(docId));
        const refused = opts.partial ? meta.get(refusalKey(docId)) : null;
        const req = docs.get(docId);
        let result: AppendResult;
        req.onsuccess = guard(() => {
          if ((state.result as StateRow | undefined)?.deleting)
            throw new LocalStoreError('closed', 'local store is being deleted');
          const epoch = (copy.result as CopyRow | undefined)?.epoch ?? 0;
          if (opts.epoch != null && opts.epoch !== epoch) {
            result = { outcome: 'stale', epoch };
            return;
          }
          if (refused) {
            const refusals = (refused.result as RefusalRow | undefined)?.refusals ?? [];
            const reason = refusedBefore(refusals, update, opts.since ?? 0);
            if (reason) {
              result = { outcome: 'refused', reason };
              return;
            }
          }
          result = { outcome: 'stored', epoch };
          const prev = req.result as DocRecord | undefined;
          // A tab that loaded the page from the server writes all of it: whole again.
          const partial = prev
            ? prev.partial === true && (local || opts.partial === true)
            : opts.partial === true;
          tx.objectStore('updates').add({
            docId,
            update,
            local,
            at,
            ...(local && opts.sending ? { sending: true } : {}),
            ...(local && opts.by ? { by: opts.by } : {}),
          } satisfies UpdateRow);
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
            title: title ?? prev?.title ?? null,
            ...(partial ? { partial } : {}),
          } satisfies DocRecord);
        });
        return () => result;
      },
      STRICT,
    );
  }

  /** The page's stored record and updates, or null when nothing is stored for it. */
  async loadDoc(docId: string): Promise<LoadedDoc | null> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates', 'meta'], 'readonly', (tx) => {
      const rec = tx.objectStore('docs').get(docId);
      const rows = tx.objectStore('updates').index('doc').getAll(docId);
      const copy = tx.objectStore('meta').get(copyKey(docId));
      const refused = tx.objectStore('meta').get(refusalKey(docId));
      return () => {
        const record = rec.result as DocRecord | undefined;
        if (!record) return null;
        const updates: Uint8Array[] = [];
        const localUpdates: Uint8Array[] = [];
        const read: LoadedDoc['rows'] = [];
        let corruptRows = 0;
        for (const r of rows.result as UpdateRow[]) {
          const u = bytesOf(r?.update);
          if (!u) {
            corruptRows++;
            continue;
          }
          updates.push(u);
          if (r.local) localUpdates.push(u);
          read.push({ update: u, local: r.local, by: r.by ?? '', at: r.at });
        }
        const epoch = (copy.result as CopyRow | undefined)?.epoch ?? 0;
        const refusals = (refused.result as RefusalRow | undefined)?.refusals ?? [];
        return { record, updates, localUpdates, corruptRows, epoch, rows: read, refusals };
      };
    });
  }

  /**
   * What is stored of a page now, for a tab that has it open already: the rows it doesn't know
   * (`known`), the acknowledgement and what was refused, all in one transaction. A refused edit
   * is therefore never among the rows without being among the refusals (M5).
   */
  async readPage(docId: string, known: ReadonlySet<IDBValidKey>): Promise<PageView> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates', 'meta'], 'readonly', (tx, guard) => {
      const updates = tx.objectStore('updates');
      const rec = tx.objectStore('docs').get(docId);
      const refused = tx.objectStore('meta').get(refusalKey(docId));
      const keys = updates.index('doc').getAllKeys(docId);
      const found: { key: IDBValidKey; req: IDBRequest }[] = [];
      keys.onsuccess = guard(() => {
        for (const key of keys.result)
          if (!known.has(key)) found.push({ key, req: updates.get(key) });
      });
      return () => ({
        ack: (rec.result as DocRecord | undefined)?.ack ?? null,
        refusals: (refused.result as RefusalRow | undefined)?.refusals ?? [],
        keys: keys.result,
        rows: found.map(({ key, req }) => {
          const row = req.result as UpdateRow;
          return {
            key,
            update: bytesOf(row.update),
            local: row.local,
            sending: row.sending === true,
            by: row.by ?? '',
            at: row.at,
          };
        }),
      });
    });
  }

  /**
   * Records the server's acknowledgement for a page and recomputes `unsynced` against every
   * stored local change, in one transaction (an update appended meanwhile is either seen here or
   * written after, setting `unsynced` again). A malformed acknowledgement changes nothing, nor
   * does one older than what is recorded: tabs get and write them at their own pace (M5).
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
        const keys = tx.objectStore('updates').index('doc').getAllKeys(docId);
        const rows = tx.objectStore('updates').index('doc').getAll(docId);
        let result: { unsynced: boolean } | null = null;
        rows.onsuccess = guard(() => {
          const record = rec.result as DocRecord | undefined;
          if (!record) return;
          const known = record.ack ? decodeAck(record.ack) : null;
          const older = known !== null && snapshotCovers(known, snapshot);
          const unsynced =
            notCovered(older ? known : snapshot, rows.result as UpdateRow[]).length > 0;
          result = { unsynced };
          if (record.partial && !unsynced) {
            // It was only there for these edits, and they are saved.
            for (const k of keys.result) tx.objectStore('updates').delete(k);
            docs.delete(docId);
          } else if (older) docs.put({ ...record, unsynced } satisfies DocRecord);
          else docs.put({ ...record, ack, ackAt: at, unsynced } satisfies DocRecord);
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

  /**
   * Records that its user opened the store now. False, changing nothing, when it is being
   * deleted (checked in the same transaction: a deletion decided in another tab stands).
   */
  async markOpened(): Promise<boolean> {
    this.guard();
    const at = this.now();
    return runTransaction(
      this.db,
      'meta',
      'readwrite',
      (tx, guard) => {
        const meta = tx.objectStore('meta');
        const r = meta.get('state');
        let opened = false;
        r.onsuccess = guard(() => {
          if ((r.result as StateRow | undefined)?.deleting) return;
          meta.put({ key: 'state', lastOpenedAt: at, deleting: false } satisfies StateRow);
          opened = true;
        });
        return () => opened;
      },
      STRICT,
    );
  }

  /**
   * Marks the store as being deleted, before the deletion starts: if the deletion does not
   * finish (tab closed, another tab blocking it), the next open finishes it instead of using it.
   * The conditions are checked in the same transaction, so what another tab stores meanwhile is
   * either seen here or refused there: not when a page holds unsynced changes (unless
   * `discardUnsynced`), nor when the store was opened after `unopenedSince`.
   */
  async markDeleting(
    opts: { discardUnsynced: boolean; unopenedSince?: number } = { discardUnsynced: true },
  ): Promise<'marked' | 'unsynced' | 'in-use'> {
    this.guard();
    return runTransaction(
      this.db,
      ['docs', 'meta'],
      'readwrite',
      (tx, guard) => {
        const meta = tx.objectStore('meta');
        const state = meta.get('state');
        const owner = meta.get('owner');
        const docs = tx.objectStore('docs').getAll();
        let outcome: 'marked' | 'unsynced' | 'in-use' = 'marked';
        docs.onsuccess = guard(() => {
          const st = state.result as StateRow | undefined;
          const lastOpenedAt =
            st?.lastOpenedAt ?? (owner.result as OwnerRow | undefined)?.createdAt ?? 0;
          if (st?.deleting) return; // decided already
          if (opts.unopenedSince !== undefined && lastOpenedAt > opts.unopenedSince)
            outcome = 'in-use';
          else if (!opts.discardUnsynced && (docs.result as DocRecord[]).some((d) => d.unsynced))
            outcome = 'unsynced';
          else meta.put({ key: 'state', lastOpenedAt, deleting: true } satisfies StateRow);
        });
        return () => outcome;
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
   * exactly the rows it read (M0). Changes made here and the server's stay apart: only the first
   * are ever set aside (M4). Nor are the edits of two sessions merged, or an unsaved edit moved
   * past another session's or the server's (one may build on the other): each can still be sent
   * by itself (M5). Resolves with how many rows were merged (0: nothing to do).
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
          const bytes = list.map((r) => bytesOf(r?.update));
          if (bytes.some((b) => b === null)) return;
          type Part = {
            local: boolean;
            by: string;
            at: number;
            sending: boolean;
            of: Uint8Array[];
          };
          // The server has these: no order to keep, one for each author.
          const saved: Part[] = [];
          const unsaved: Part[] = [];
          const ack = (rec.result as DocRecord | undefined)?.ack;
          const pending = new Set(notCovered(ack ? decodeAck(ack) : null, list));
          list.forEach((r, i) => {
            const { local } = r;
            const by = r.by ?? '';
            const same = (p: Part | undefined) => p?.local === local && p.by === by;
            const inOrder = local ? pending.has(r) : unsaved.length > 0;
            const into = inOrder ? unsaved : saved;
            let part = inOrder ? unsaved.at(-1) : saved.find(same);
            if (!part || !same(part)) into.push((part = { local, by, at, sending: false, of: [] }));
            part.of.push(bytes[i]!);
            part.at = Math.min(part.at, r.at);
            part.sending ||= r.sending === true;
          });
          const parts = [...saved, ...unsaved];
          if (list.length <= parts.length) return;
          let size = 0;
          for (const { local, by, sending, of, ...part } of parts) {
            const update = Y.mergeUpdates(of);
            size += update.byteLength;
            updates.add({
              docId,
              update,
              local,
              at: part.at,
              ...(sending ? { sending } : {}),
              ...(by ? { by } : {}),
            } satisfies UpdateRow);
          }
          for (const k of keys.result) updates.delete(k);
          const record = rec.result as DocRecord | undefined;
          if (record) docs.put({ ...record, rows: parts.length, bytes: size } satisfies DocRecord);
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
    return runTransaction(this.db, ['docs', 'updates', 'meta'], 'readwrite', (tx, guard) => {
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
        endCopy(tx, docId, guard);
      });
      return () => outcome;
    });
  }

  /**
   * The server will never take this page's unsaved changes: access is gone, or it refused them
   * (M4). In one transaction the page's copy is deleted, so nothing of it is sent again and the
   * next load starts from the server, and the user's own unsaved changes, if any, are kept apart
   * for them: the changes themselves and the text they can read. Nothing else of the page is
   * kept. Which changes were refused is remembered even after the user lets go of them.
   * Idempotent, and safe when several tabs do it for the same page.
   */
  async refuse(docId: string, opts: RefuseOptions): Promise<RefuseOutcome> {
    this.guard();
    const at = this.now();
    const source = opts.from ?? docId;
    return runTransaction(
      this.db,
      ['docs', 'updates', 'meta'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        const updates = tx.objectStore('updates');
        const meta = tx.objectStore('meta');
        const rec = docs.get(source);
        const known = meta.get(refusalKey(docId));
        const keys = updates.index('doc').getAllKeys(source);
        const rows = updates.index('doc').getAll(source);
        let outcome: RefuseOutcome = 'none';
        rows.onsuccess = guard(() => {
          const record = rec.result as DocRecord | undefined;
          if (opts.unchangedSince && (!record || !sameRevision(keys.result, opts.unchangedSince))) {
            outcome = 'changed';
            return;
          }
          const list = rows.result as UpdateRow[];
          const ack = record?.ack ? decodeAck(record.ack) : null;
          let own = notCovered(ack, list);
          const others = opts.onlyPending && opts.pending ? unrelated(list, own, opts.pending) : [];
          own = own.filter((r) => !others.includes(r));
          const staying = new Set(others.length > 0 ? list.filter((r) => !own.includes(r)) : []);
          const readable = own.map((r) => bytesOf(r.update)).filter((u) => u !== null);
          const parts = readable.map((u) => beyond(ack, u));
          if (opts.pending) parts.push(opts.pending);
          const update = parts.length > 0 ? Y.mergeUpdates(parts) : null;
          const edits = update ? editsOf(update) : null;
          const refusals = (known.result as RefusalRow | undefined)?.refusals ?? [];
          // Changes of theirs that can't be read are kept as they are: maybe something can.
          const unreadable = new Set(own.filter((r) => bytesOf(r.update) === null));

          const asideId = newAsideId(docId, at);
          let bytes = 0;
          if (update && edits && !isEmpty(edits)) {
            const seen = union(refusals.map((r) => r.edits));
            if (contains(seen, edits)) outcome = 'known';
            else {
              const page = new Y.Doc();
              for (const r of list) {
                const u = bytesOf(r.update);
                if (u) Y.applyUpdate(page, u);
              }
              if (opts.page) Y.applyUpdate(page, opts.page);
              Y.applyUpdate(page, update);
              const recovered = recover(page, update);
              page.destroy();
              updates.add({
                docId: asideId,
                update,
                local: true,
                at,
                recovered,
              } satisfies UpdateRow);
              bytes = update.byteLength;
              meta.put({
                key: refusalKey(docId),
                refusals: [...refusals, { at, reason: opts.reason, edits }],
              } satisfies RefusalRow);
              outcome = 'set-aside';
            }
          }
          keys.result.forEach((k, i) => {
            if (staying.has(list[i]!)) return;
            if (unreadable.has(list[i]!)) updates.put({ ...list[i]!, docId: asideId }, k);
            else updates.delete(k);
          });
          if (record && staying.size > 0)
            docs.put({
              ...record,
              unsynced: true,
              rows: staying.size,
              bytes: [...staying].reduce((n, r) => n + (bytesOf(r.update)?.byteLength ?? 0), 0),
            } satisfies DocRecord);
          else {
            docs.delete(source);
            if (source === docId) endCopy(tx, docId, guard);
          }
          if (unreadable.size > 0) outcome = 'set-aside';
          if (outcome !== 'set-aside') return;
          docs.put({
            docId: asideId,
            pageId: docId,
            workspaceId: record?.workspaceId ?? opts.workspaceId,
            title: opts.title ?? record?.title ?? null,
            reason: opts.reason,
            reduced: true,
            state: 'quarantined',
            unsynced: true,
            ack: null,
            ackAt: null,
            rows: (bytes > 0 ? 1 : 0) + unreadable.size,
            bytes,
            createdAt: at,
            updatedAt: at,
            openedAt: record?.openedAt ?? at,
          } satisfies DocRecord);
        });
        return () => outcome;
      },
      STRICT,
    );
  }

  /** Why `pending` must not be sent: it holds changes of this page refused before; else null. */
  async refusedBefore(
    docId: string,
    pending: Uint8Array,
    since: number,
    ack?: Y.Snapshot | null,
  ): Promise<RefusalReason | null> {
    this.guard();
    const refusals = await runTransaction(this.db, 'meta', 'readonly', (tx) => {
      const r = tx.objectStore('meta').get(refusalKey(docId));
      return () => (r.result as RefusalRow | undefined)?.refusals ?? [];
    });
    return refusedBefore(refusals, pending, since, ack);
  }

  /** Everything set aside for this user, newest first. */
  async listSetAside(): Promise<SetAsideDoc[]> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates'], 'readonly', (tx, guard) => {
      const recs = tx.objectStore('docs').getAll();
      const found: { r: DocRecord; req: IDBRequest }[] = [];
      recs.onsuccess = guard(() => {
        for (const r of recs.result as DocRecord[])
          if (r.state === 'quarantined')
            found.push({ r, req: tx.objectStore('updates').index('doc').getAll(r.docId) });
      });
      return () =>
        found
          .map(({ r, req }) => {
            const rows = req.result as UpdateRow[];
            return {
              id: r.docId,
              pageId: pageOf(r),
              workspaceId: r.workspaceId,
              title: r.title ?? null,
              reason: r.reason ?? ('unreadable' as const),
              at: r.updatedAt,
              content: rows.find((u) => u.recovered)?.recovered ?? readWholeCopy(r, rows),
            };
          })
          .sort((a, b) => b.at - a.at);
    });
  }

  /**
   * Deletes something set aside: only ever at its owner's explicit request. Idempotent. That its
   * changes were refused stays recorded, so a tab still holding them can't send them.
   */
  async dismissSetAside(id: string): Promise<void> {
    this.guard();
    await runTransaction(
      this.db,
      ['docs', 'updates'],
      'readwrite',
      (tx, guard) => {
        const docs = tx.objectStore('docs');
        const updates = tx.objectStore('updates');
        const rec = docs.get(id);
        const keys = updates.index('doc').getAllKeys(id);
        keys.onsuccess = guard(() => {
          if ((rec.result as DocRecord | undefined)?.state !== 'quarantined') return;
          for (const k of keys.result) updates.delete(k);
          docs.delete(id);
        });
        return () => undefined;
      },
      STRICT,
    );
  }

  /**
   * Sets a page's stored copy aside whole, because it can't be read back or sorted into the
   * user's changes and the rest: `refuse` is the way otherwise. Its rows move under a separate id
   * in one transaction, so the page loads from the server next time and they are never sent
   * again. Resolves with the id they were kept under, or null when nothing was stored.
   */
  async setAside(docId: string, reason: RefusalReason = 'unreadable'): Promise<string | null> {
    this.guard();
    const at = this.now();
    const asideId = newAsideId(docId, at);
    return runTransaction(
      this.db,
      ['docs', 'updates', 'meta'],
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
            pageId: docId,
            reason,
            state: 'quarantined',
            unsynced: true,
            updatedAt: at,
          });
          docs.delete(docId);
          endCopy(tx, docId, guard);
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

  /** As `listDocs`, each with the revision of what is stored, read in the same transaction. */
  async listCopies(): Promise<{ record: DocRecord; revision: Revision }[]> {
    this.guard();
    return runTransaction(this.db, ['docs', 'updates'], 'readonly', (tx, guard) => {
      const recs = tx.objectStore('docs').getAll();
      let found: { record: DocRecord; keys: IDBRequest<IDBValidKey[]> }[] = [];
      recs.onsuccess = guard(() => {
        const rows = tx.objectStore('updates').index('doc');
        found = (recs.result as DocRecord[]).map((record) => ({
          record,
          keys: rows.getAllKeys(record.docId),
        }));
      });
      return () => found.map(({ record, keys }) => ({ record, revision: keys.result }));
    });
  }

  /** How many pages hold changes the server has not acknowledged. */
  async unsyncedCount(): Promise<number> {
    return (await this.listDocs()).filter((d) => d.unsynced).length;
  }
}
