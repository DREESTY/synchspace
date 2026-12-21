/**
 * The few IndexedDB primitives the local store is built on (Phase 6 M0).
 *
 * Rules, each checked by idb.test.ts and the real-browser spike (e2e/spike):
 * - A write counts as stored only when its transaction fires `complete`. `runTransaction`
 *   resolves then and never earlier; a request's `success` is not enough, because the
 *   transaction can still abort afterwards (quota, a later failing request, a closed database).
 * - Every failure is reported: request errors, `abort` and `error` events become a rejected
 *   promise with a typed `LocalStoreError`. Nothing is swallowed.
 * - A transaction is atomic: when it aborts, none of its writes are kept (the browser's
 *   guarantee). Writes that belong together (an update and its metadata) go in one transaction.
 * - Nothing here reopens a database by itself. Once a connection is closed (sign-out, another
 *   tab deleting the database), using it fails with `closed` instead of recreating anything.
 */

export type LocalStoreErrorKind =
  /** The browser refused to store more (`QuotaExceededError`). */
  | 'quota'
  /** No IndexedDB here (private mode in some browsers, disabled storage, a broken profile). */
  | 'unavailable'
  /** The connection was closed (sign-out, deletion by another tab, browser shutting down). */
  | 'closed'
  /** The transaction was aborted without a more specific reason. */
  | 'aborted'
  /** The stored database is newer than this code (another tab runs a newer version). */
  | 'version'
  /** A stored record could not be read back as what it should be. */
  | 'corrupt'
  | 'unknown';

export class LocalStoreError extends Error {
  readonly kind: LocalStoreErrorKind;
  override readonly cause?: unknown;

  constructor(kind: LocalStoreErrorKind, message: string, cause?: unknown) {
    super(message);
    this.name = 'LocalStoreError';
    this.kind = kind;
    this.cause = cause;
  }
}

function nameOf(e: unknown): string {
  if (e && typeof e === 'object' && 'name' in e && typeof e.name === 'string') return e.name;
  return '';
}

/** Maps a DOMException (or anything thrown by IndexedDB) to a typed error. */
export function toLocalStoreError(e: unknown, fallback: LocalStoreErrorKind = 'unknown') {
  if (e instanceof LocalStoreError) return e;
  const name = nameOf(e);
  const message = e instanceof Error ? e.message : String(e ?? 'IndexedDB error');
  switch (name) {
    case 'QuotaExceededError':
      return new LocalStoreError('quota', message, e);
    case 'InvalidStateError':
      return new LocalStoreError('closed', message, e);
    case 'VersionError':
      return new LocalStoreError('version', message, e);
    case 'AbortError':
      return new LocalStoreError('aborted', message, e);
    case 'DataError':
    case 'DataCloneError':
      return new LocalStoreError('corrupt', message, e);
    case 'SecurityError':
    case 'UnknownError':
    case 'NotSupportedError':
      return new LocalStoreError('unavailable', message, e);
    default:
      return new LocalStoreError(fallback, message, e);
  }
}

/** The IndexedDB of this page, or null where there is none. */
export function defaultFactory(): IDBFactory | null {
  try {
    return typeof indexedDB === 'undefined' ? null : indexedDB;
  } catch {
    return null; // some browsers throw on access when storage is disabled
  }
}

export type OpenOptions = {
  /** Creates or changes object stores; runs inside the version-change transaction. */
  upgrade: (db: IDBDatabase, oldVersion: number, tx: IDBTransaction) => void;
  /**
   * Another connection wants to delete or upgrade this database. The connection is closed
   * before this is called, so the other side never waits (`blocked`) on this tab.
   */
  onVersionChange?: () => void;
  /** The browser closed the connection itself (storage cleared, disk error). */
  onUnexpectedClose?: () => void;
};

/**
 * Opens (creating or upgrading) a database. An upgrade that throws aborts the version change:
 * the database stays as it was and this rejects.
 */
export function openDatabase(
  factory: IDBFactory,
  name: string,
  version: number,
  options: OpenOptions,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(name, version);
    } catch (e) {
      reject(toLocalStoreError(e, 'unavailable'));
      return;
    }
    let upgradeError: unknown = null;
    req.onupgradeneeded = (event) => {
      const tx = req.transaction;
      if (!tx) return;
      try {
        options.upgrade(req.result, event.oldVersion, tx);
      } catch (e) {
        upgradeError = e;
        tx.abort();
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        options.onVersionChange?.();
      };
      db.onclose = () => options.onUnexpectedClose?.();
      resolve(db);
    };
    req.onerror = (event) => {
      event.preventDefault();
      reject(toLocalStoreError(upgradeError ?? req.error, 'unavailable'));
    };
    // Another tab holds an older version open and did not close it. Waiting is right: our
    // connections always close on `versionchange`, so this only lasts while an old tab runs.
    req.onblocked = () => {};
  });
}

export type TransactionOptions = {
  /**
   * 'strict' asks the browser to flush to disk before `complete` (slower); 'relaxed' lets it
   * report `complete` once the write is handed to the operating system. Either survives a
   * browser crash; neither survives a failing disk. Browsers without the option ignore it.
   */
  durability?: 'strict' | 'relaxed' | 'default';
};

/** Wraps a request callback: if it throws, the transaction aborts and reports that error. */
export type Guard = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => void;

/**
 * Runs `body` in one transaction and resolves with its result once the transaction has
 * committed. `body` must issue its requests synchronously (or from request callbacks wrapped
 * in `guard`); it returns a function read after commit, so results are only seen when they are
 * durable. Rejects, with every write undone, if `body` or a guarded callback throws, a request
 * fails or the transaction aborts.
 */
export function runTransaction<T>(
  db: IDBDatabase,
  stores: string | string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction, guard: Guard) => () => T,
  options: TransactionOptions = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx =
        options.durability && options.durability !== 'default'
          ? db.transaction(stores, mode, { durability: options.durability })
          : db.transaction(stores, mode);
    } catch (e) {
      reject(toLocalStoreError(e, 'closed'));
      return;
    }
    let failure: unknown = null;
    let read: () => T;
    tx.oncomplete = () => {
      try {
        resolve(read());
      } catch (e) {
        reject(toLocalStoreError(e, 'corrupt'));
      }
    };
    // A failing request bubbles `error` to the transaction, which then aborts. Keep the most
    // specific cause: the request's error, else the transaction's own.
    tx.onerror = (event) => {
      const target = event.target as IDBRequest | null;
      failure ??= target?.error ?? tx.error;
    };
    tx.onabort = () => {
      reject(toLocalStoreError(failure ?? tx.error, 'aborted'));
    };
    const abortWith = (e: unknown) => {
      failure ??= e;
      try {
        tx.abort();
      } catch {
        // already finished: onabort/oncomplete decides
      }
    };
    const guard: Guard =
      (fn) =>
      (...args) => {
        try {
          fn(...args);
        } catch (e) {
          abortWith(e);
        }
      };
    try {
      read = body(tx, guard);
    } catch (e) {
      abortWith(e);
    }
  });
}

/**
 * Deletes a database and resolves once it is gone. Other connections get `versionchange` and,
 * opened by `openDatabase`, close at once; `onBlocked` reports one that did not (yet).
 */
export function deleteDatabase(
  factory: IDBFactory,
  name: string,
  onBlocked?: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.deleteDatabase(name);
    } catch (e) {
      reject(toLocalStoreError(e, 'unavailable'));
      return;
    }
    req.onsuccess = () => resolve();
    req.onerror = (event) => {
      event.preventDefault();
      reject(toLocalStoreError(req.error, 'unknown'));
    };
    req.onblocked = () => onBlocked?.();
  });
}

/** Names of the databases of this origin, where the browser can list them. */
export async function listDatabases(factory: IDBFactory): Promise<string[] | null> {
  if (typeof factory.databases !== 'function') return null;
  try {
    const all = await factory.databases();
    return all.map((d) => d.name).filter((n): n is string => typeof n === 'string');
  } catch (e) {
    throw toLocalStoreError(e, 'unavailable');
  }
}
