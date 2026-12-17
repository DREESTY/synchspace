import type pg from 'pg';
import * as Y from 'yjs';

/** Advisory lock class for a document's Yjs state (the backend's tree lock uses 0x53534454). */
const LOCK_CLASS = 0x53534443; // "SSDC"

export interface StoredDocument {
  /** Snapshot first (if any), then the logged updates in order. */
  updates: Uint8Array[];
  /** Bytes loaded in total. */
  bytes: number;
  /** Logged updates not yet compacted into the snapshot. */
  rowsSinceSnapshot: number;
  bytesSinceSnapshot: number;
}

export interface CompactionResult {
  /** Updates folded into the snapshot (0: nothing to do). */
  merged: number;
  /** Size of the new snapshot. */
  bytes: number;
}

/**
 * A document's Yjs state in Postgres (V8): `document_snapshots` (one compacted state per document)
 * plus `document_updates` (the append-only log since). Connects as `syncspace_collab`, which can
 * touch only these two tables and read `documents(id, workspace_id, deleted_at)`.
 *
 * Appends take the document's advisory lock in shared mode and compaction takes it exclusively,
 * so compaction never runs while an append is uncommitted: otherwise an update that got a lower
 * `seq` but committed later could be deleted with the merged rows, or skipped on load.
 */
/** A stored row older than this can no longer be overtaken by one committing late (M4). */
const SETTLED_SECONDS = 10;
const READ_SINCE_TIMEOUT_MS = 10_000;

export class DocumentStore {
  constructor(private readonly pool: pg.Pool) {}

  /** Snapshot and log, read in one snapshot-isolated transaction (consistent with compaction). */
  async load(documentId: string): Promise<StoredDocument> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snap = await client.query<{ state: Buffer; last_seq: string }>(
        'SELECT state, last_seq FROM document_snapshots WHERE document_id = $1',
        [documentId],
      );
      const lastSeq = snap.rows[0]?.last_seq ?? '0';
      const rows = await client.query<{ update: Buffer }>(
        'SELECT "update" FROM document_updates WHERE document_id = $1 AND seq > $2 ORDER BY seq',
        [documentId, lastSeq],
      );
      await client.query('COMMIT');
      const updates: Uint8Array[] = [];
      let bytes = 0;
      if (snap.rows[0]) {
        updates.push(new Uint8Array(snap.rows[0].state));
        bytes += snap.rows[0].state.byteLength;
      }
      let logBytes = 0;
      for (const r of rows.rows) {
        updates.push(new Uint8Array(r.update));
        logBytes += r.update.byteLength;
      }
      return {
        updates,
        bytes: bytes + logBytes,
        rowsSinceSnapshot: rows.rows.length,
        bytesSinceSnapshot: logBytes,
      };
    } catch (e) {
      failure = e as Error;
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      // A client that failed mid-transaction is discarded rather than returned to the pool.
      client.release(failure);
    }
  }

  /**
   * What was stored after `mark` (Phase 5 M4, the fan-out's reconciliation of open documents).
   * Identity values can commit out of order (two appends at once), so the returned mark only
   * moves past rows older than {@link SETTLED_SECONDS}: newer ones are read again next time (a
   * no-op for a document that has them). Without a mark: the rows after the settled point (a
   * document just loaded has everything older). If compaction folded rows after the mark into
   * the snapshot: everything (snapshot and log). One snapshot-isolated, read-only transaction,
   * with a statement timeout so a slow database can't hold the connection.
   */
  async readSince(
    documentId: string,
    mark: string | undefined,
  ): Promise<{ updates: Uint8Array[]; mark: string; full: boolean }> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${READ_SINCE_TIMEOUT_MS}`);
      const snap = await client.query<{ state: Buffer; last_seq: string }>(
        'SELECT state, last_seq FROM document_snapshots WHERE document_id = $1',
        [documentId],
      );
      const snapshotSeq = BigInt(snap.rows[0]?.last_seq ?? '0');
      const updates: Uint8Array[] = [];
      let from: bigint;
      let full = false;
      if (mark === undefined) {
        const settled = await client.query<{ seq: string | null }>(
          `SELECT max(seq) AS seq FROM document_updates
            WHERE document_id = $1 AND created_at < now() - interval '${SETTLED_SECONDS} seconds'`,
          [documentId],
        );
        const s = BigInt(settled.rows[0]?.seq ?? '0');
        from = s > snapshotSeq ? s : snapshotSeq;
      } else if (snapshotSeq > BigInt(mark)) {
        full = true;
        from = snapshotSeq;
        updates.push(new Uint8Array(snap.rows[0]!.state));
      } else {
        from = BigInt(mark);
      }
      const rows = await client.query<{ seq: string; update: Buffer; settled: boolean }>(
        `SELECT seq, "update", created_at < now() - interval '${SETTLED_SECONDS} seconds' AS settled
           FROM document_updates WHERE document_id = $1 AND seq > $2 ORDER BY seq`,
        [documentId, from.toString()],
      );
      await client.query('COMMIT');
      let next = from;
      let unsettled = false;
      for (const r of rows.rows) {
        updates.push(new Uint8Array(r.update));
        // The mark stops at the first unsettled row: an older one may still commit before it.
        if (!r.settled) unsettled = true;
        if (!unsettled) next = BigInt(r.seq);
      }
      return { updates, mark: next.toString(), full };
    } catch (e) {
      failure = e as Error;
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release(failure);
    }
  }

  /** Appends one update; resolves only once it is committed. */
  async append(documentId: string, update: Uint8Array): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock_shared($1, hashtext($2))', [
        LOCK_CLASS,
        documentId,
      ]);
      await client.query('INSERT INTO document_updates (document_id, "update") VALUES ($1, $2)', [
        documentId,
        Buffer.from(update.buffer, update.byteOffset, update.byteLength),
      ]);
    });
  }

  /**
   * Folds the log into the snapshot, in one transaction under the exclusive lock: merge (through a
   * Y.Doc, so deleted content is garbage-collected), upsert the snapshot, delete the merged rows.
   * A failure anywhere rolls all of it back and the previous snapshot and log are untouched.
   */
  async compact(documentId: string): Promise<CompactionResult> {
    return this.inTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        LOCK_CLASS,
        documentId,
      ]);
      const snap = await client.query<{ state: Buffer; last_seq: string }>(
        'SELECT state, last_seq FROM document_snapshots WHERE document_id = $1',
        [documentId],
      );
      const lastSeq = snap.rows[0]?.last_seq ?? '0';
      const rows = await client.query<{ seq: string; update: Buffer }>(
        'SELECT seq, "update" FROM document_updates WHERE document_id = $1 AND seq > $2 ORDER BY seq',
        [documentId, lastSeq],
      );
      if (rows.rows.length === 0) return { merged: 0, bytes: snap.rows[0]?.state.byteLength ?? 0 };
      const doc = new Y.Doc();
      try {
        if (snap.rows[0]) Y.applyUpdate(doc, new Uint8Array(snap.rows[0].state));
        for (const r of rows.rows) Y.applyUpdate(doc, new Uint8Array(r.update));
        const state = Y.encodeStateAsUpdate(doc);
        const stateVector = Y.encodeStateVector(doc);
        const maxSeq = rows.rows[rows.rows.length - 1]!.seq;
        await client.query(
          `INSERT INTO document_snapshots (document_id, state, state_vector, last_seq, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (document_id) DO UPDATE
             SET state = EXCLUDED.state, state_vector = EXCLUDED.state_vector,
                 last_seq = EXCLUDED.last_seq, updated_at = now()`,
          [documentId, Buffer.from(state), Buffer.from(stateVector), maxSeq],
        );
        await client.query('DELETE FROM document_updates WHERE document_id = $1 AND seq <= $2', [
          documentId,
          maxSeq,
        ]);
        return { merged: rows.rows.length, bytes: state.byteLength };
      } finally {
        doc.destroy();
      }
    });
  }

  /**
   * Gives a page its first content (M8), only if it has none: under the exclusive lock, so of two
   * servers (or two attempts) initialising the same page, one writes and the other finds it done.
   * Returns whether this call wrote it.
   */
  async initialize(documentId: string, update: Uint8Array): Promise<boolean> {
    return this.inTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        LOCK_CLASS,
        documentId,
      ]);
      const existing = await client.query(
        `SELECT 1 FROM document_snapshots WHERE document_id = $1
         UNION ALL SELECT 1 FROM document_updates WHERE document_id = $1 LIMIT 1`,
        [documentId],
      );
      if (existing.rows.length > 0) return false;
      await client.query('INSERT INTO document_updates (document_id, "update") VALUES ($1, $2)', [
        documentId,
        Buffer.from(update.buffer, update.byteOffset, update.byteLength),
      ]);
      return true;
    });
  }

  /**
   * Keeps a copy of a page's stored state the first time it is found to break the content rules
   * (V11 `document_content_backups`; later calls keep the first copy). `problems` holds categories
   * and counts only. Returns whether this call stored it.
   */
  async backupOnce(
    documentId: string,
    state: Uint8Array,
    problems: Record<string, number>,
  ): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO document_content_backups (document_id, state, problems) VALUES ($1, $2, $3)
       ON CONFLICT (document_id) DO NOTHING`,
      [documentId, Buffer.from(state), JSON.stringify(problems)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  private async inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      failure = e as Error;
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release(failure);
    }
  }
}

/** Postgres foreign-key violation: the document row is gone (purged). */
export function isForeignKeyViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23503';
}
