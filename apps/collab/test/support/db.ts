import { randomUUID } from 'node:crypto';
import pg from 'pg';

/**
 * The integration tests use the real, migrated database (Compose locally; the e2e CI job, after the
 * backend has run its migrations). The collab server connects as `syncspace_collab` exactly as in
 * production; fixtures (users, workspaces, document rows, which collab may not write) are made with
 * the superuser connection.
 */
export const COLLAB_URL =
  process.env.COLLAB_TEST_DATABASE_URL ??
  'postgres://syncspace_collab:syncspace_collab_dev@localhost:5433/syncspace';
export const ADMIN_URL =
  process.env.COLLAB_TEST_ADMIN_DATABASE_URL ??
  'postgres://postgres:postgres_dev@localhost:5433/syncspace';
export const REDIS_URL = process.env.COLLAB_TEST_REDIS_URL ?? 'redis://localhost:6379';

export const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 4 });

/** UUIDv7-shaped random id (the schema only needs a UUID; v7 keeps it like production ids). */
export function newId(): string {
  const hex = randomUUID().replace(/-/g, '');
  const ts = Date.now().toString(16).padStart(12, '0');
  const v7 = `${ts}7${hex.slice(13, 16)}${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 32)}`;
  return `${v7.slice(0, 8)}-${v7.slice(8, 12)}-${v7.slice(12, 16)}-${v7.slice(16, 20)}-${v7.slice(20, 32)}`;
}

export interface Fixture {
  userId: string;
  workspaceId: string;
  documentId: string;
}

/** A user, a workspace they own, and one document in it. */
export async function fixture(): Promise<Fixture> {
  const userId = newId();
  const workspaceId = newId();
  const documentId = newId();
  const tag = userId.replace(/-/g, '').slice(-12);
  await admin.query(
    `INSERT INTO users (id, email, username, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [userId, `collab-${tag}@example.com`, `collab_${tag}`],
  );
  // The owner's membership must exist when the transaction commits (a deferred schema check).
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO workspaces (id, name, slug, owner_id, created_by) VALUES ($1, 'Collab test', $2, $3, $3)`,
      [workspaceId, `collab-${tag}`, userId],
    );
    await client.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'OWNER')`,
      [workspaceId, userId],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  await addDocument(workspaceId, userId, documentId);
  return { userId, workspaceId, documentId };
}

export async function addDocument(
  workspaceId: string,
  ownerId: string,
  documentId = newId(),
): Promise<string> {
  await admin.query(
    `INSERT INTO documents (id, workspace_id, owner_id, created_by, position)
     VALUES ($1, $2, $3, $3, $4)`,
    [documentId, workspaceId, ownerId, `V${documentId.slice(-12)}V`],
  );
  return documentId;
}

export async function updateRows(documentId: string): Promise<number> {
  const r = await admin.query<{ n: string }>(
    'SELECT count(*) AS n FROM document_updates WHERE document_id = $1',
    [documentId],
  );
  return Number(r.rows[0]!.n);
}

export async function snapshotSeq(documentId: string): Promise<number | null> {
  const r = await admin.query<{ last_seq: string }>(
    'SELECT last_seq FROM document_snapshots WHERE document_id = $1',
    [documentId],
  );
  return r.rows[0] ? Number(r.rows[0].last_seq) : null;
}

export async function purgeDocument(documentId: string): Promise<void> {
  await admin.query('DELETE FROM documents WHERE id = $1', [documentId]);
}
