import { STORED_ORIGIN } from '../origins.js';
import type {
  Document,
  Extension,
  afterUnloadDocumentPayload,
  connectedPayload,
  onLoadDocumentPayload,
  onStoreDocumentPayload,
} from '@hocuspocus/server';
import type { Logger } from 'pino';
import * as Y from 'yjs';
import { CLOSE_CODES, refusal } from '../extensions/close-reasons.js';
import type { Metrics } from '../metrics.js';
import { parseRoomName } from '../rooms.js';
import { documentContentModel, type ContentModel } from '@syncspace/shared/editor';
import { type Authorizer, BackendUnavailableError } from '../auth/authorizer.js';
import { checkStoredState, problemCount } from '../content/check-stored.js';
import { buildInitialUpdate } from '../content/initial-content.js';
import { sessionOf } from '../extensions/access-control.js';
import { type DocumentStore, isForeignKeyViolation } from './store.js';

/** Transaction origin of updates replayed from the database (never appended again). */
const LOADED = Symbol('syncspace-persistence-load');

export interface PersistenceOptions {
  store: DocumentStore;
  /** Asks the backend where a never-opened page's first content comes from (M8). */
  authorizer: Pick<Authorizer, 'initialContent'>;
  /** The content rules (default: the shared document schema's). */
  contentModel?: ContentModel;
  logger: Logger;
  metrics: Metrics;
  compactAfterUpdates: number;
  compactAfterBytes: number;
  maxDocumentBytes: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
}

interface DocState {
  documentId: string;
  documentName: string;
  document: Document;
  /** Applied in memory, not yet committed: never acknowledged. */
  pending: Uint8Array[];
  pendingBytes: number;
  /** Updates taken off `pending` by a flush whose write has not settled yet: not committed either. */
  writing: number;
  /** Upper bound of the document's encoded size (for the size limit). */
  size: number;
  rowsSinceSnapshot: number;
  bytesSinceSnapshot: number;
  /** Flushes and compactions of one document run one after another. */
  chain: Promise<void>;
  retryTimer: NodeJS.Timeout | undefined;
  retryDelay: number;
  lastPayload: onStoreDocumentPayload | undefined;
  /** The document row was purged: nothing more can be stored. */
  gone: boolean;
  /** The acknowledgement for everything committed so far (set at load and after each commit). */
  durable: string;
}

/**
 * The acknowledgement a client uses to show "Saved": the stored state as a Yjs snapshot (state
 * vector plus delete set) and, for convenience, the state vector alone. A client marks one of its
 * own updates saved when `Y.snapshotContainsUpdate(snapshot, update)` is true. The state vector
 * alone is not enough: deleting text does not advance it, so it would call a deletion saved
 * before it is.
 */
export function persistedMessage(snapshot: Uint8Array, stateVector: Uint8Array): string {
  return JSON.stringify({
    type: 'persisted',
    snapshot: Buffer.from(snapshot).toString('base64'),
    stateVector: Buffer.from(stateVector).toString('base64'),
  });
}

/**
 * Durable Yjs storage (docs/ARCHITECTURE.md §4) as a Hocuspocus extension.
 *
 * - **Load:** snapshot + log, replayed into the document; a load failure refuses the connection
 *   (a client is never served an empty document in place of one that could not be read).
 * - **Capture:** every update applied in memory is queued; Hocuspocus calls `onStoreDocument` after
 *   `debounce` ms (at most `maxDebounce`), and immediately when the last client leaves.
 * - **Store:** the queue is merged into one update and appended in its own transaction. Only after
 *   COMMIT is a `persisted` message broadcast, carrying the snapshot taken when the batch was cut:
 *   every update that snapshot contains is durable (see persistedMessage).
 * - **Failure:** the batch goes back to the front of the queue, no acknowledgement is sent, the
 *   document stays in memory (Hocuspocus keeps documents whose store failed) and the store is
 *   retried with backoff. Clients keep their unacknowledged changes and resend them on reconnect,
 *   so even a crash while the database is down loses nothing a client was told is saved.
 * - **Connect:** a new connection is sent the acknowledgement for what is already committed, so
 *   a client whose acknowledgement was lost clears what it resends (a no-op for the document).
 * - **Compaction** after `compactAfterUpdates` rows or `compactAfterBytes` (see DocumentStore).
 */
export class Persistence implements Extension {
  readonly extensionName = 'syncspace-persistence';
  readonly priority = 500;

  private readonly states = new Map<string, DocState>();
  private readonly retryInitialMs: number;
  private readonly retryMaxMs: number;

  private readonly model: ContentModel;

  constructor(private readonly opts: PersistenceOptions) {
    this.retryInitialMs = opts.retryInitialMs ?? 1_000;
    this.retryMaxMs = opts.retryMaxMs ?? 30_000;
    this.model = opts.contentModel ?? documentContentModel();
  }

  /**
   * Updates of a loaded document not yet committed (tests and diagnostics): those queued and those
   * in a write still in progress, so 0 means everything applied here has been committed.
   */
  unsaved(documentName: string): number {
    const st = this.states.get(documentName);
    return st ? st.pending.length + st.writing : 0;
  }

  async onLoadDocument({ document, documentName, context }: onLoadDocumentPayload): Promise<void> {
    const room = parseRoomName(documentName);
    if (!room) throw refusal('not-found');
    let stored;
    try {
      stored = await this.opts.store.load(room.documentId);
      if (stored.updates.length === 0) {
        // Never opened: a page from a template or a copy gets its first content now (M8).
        if (await this.initialize(room, context))
          stored = await this.opts.store.load(room.documentId);
      } else {
        await this.checkStored(room.documentId, stored.updates);
      }
    } catch (e) {
      if (isRefusal(e)) throw e;
      this.opts.logger.error(
        { documentId: room.documentId, err: (e as Error).message },
        'document load failed',
      );
      throw refusal('unavailable');
    }
    for (const update of stored.updates) Y.applyUpdate(document, update, LOADED);

    const st: DocState = {
      documentId: room.documentId,
      documentName,
      document,
      pending: [],
      pendingBytes: 0,
      writing: 0,
      size: stored.bytes,
      rowsSinceSnapshot: stored.rowsSinceSnapshot,
      bytesSinceSnapshot: stored.bytesSinceSnapshot,
      chain: Promise.resolve(),
      retryTimer: undefined,
      retryDelay: this.retryInitialMs,
      lastPayload: undefined,
      gone: false,
      // Everything in memory now was loaded from the database.
      durable: persistedMessage(
        Y.encodeSnapshot(Y.snapshot(document)),
        Y.encodeStateVector(document),
      ),
    };
    this.states.set(documentName, st);
    document.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === LOADED || origin === STORED_ORIGIN) return; // already in the database
      st.pending.push(update);
      st.pendingBytes += update.byteLength;
      st.size += update.byteLength;
    });
    if (this.needsCompaction(st)) void this.enqueue(st, () => this.compact(st));
  }

  /**
   * Throws `too-large` if the message would take the stored document past its limit. Called by
   * access control right before it applies a write (not a hook of its own: a hook would run after
   * that apply).
   */
  admit(documentName: string, message: Uint8Array): void {
    const st = this.states.get(documentName);
    if (st && st.size + message.byteLength > this.opts.maxDocumentBytes) throw refusal('too-large');
  }

  /**
   * Tells a new connection what is already stored. A client whose acknowledgement was lost (the
   * socket dropped after the commit) resends updates the server already has; applying them
   * changes nothing, so no store and no broadcast would follow, and the client would show its
   * changes unsaved for good. Only committed state is acknowledged, never what is in memory.
   */
  async connected({ documentName, connection }: connectedPayload): Promise<void> {
    const st = this.states.get(documentName);
    if (st && !st.gone) connection.sendStateless(st.durable);
  }

  async onStoreDocument(payload: onStoreDocumentPayload): Promise<void> {
    const st = this.states.get(payload.documentName);
    if (!st) return;
    st.lastPayload = payload;
    await this.enqueue(st, () => this.flush(st));
  }

  async afterUnloadDocument({ documentName }: afterUnloadDocumentPayload): Promise<void> {
    const st = this.states.get(documentName);
    if (!st) return;
    if (st.pending.length > 0) {
      // Only on shutdown with the database down: none of these were acknowledged, and the clients
      // that made them still hold them.
      this.opts.logger.error(
        { documentId: st.documentId, updates: st.pending.length },
        'document unloaded with unsaved updates (never acknowledged)',
      );
    }
    clearTimeout(st.retryTimer);
    this.states.delete(documentName);
  }

  // ---- first content and old content (M8) ----------------------------------------------------

  /**
   * Writes a never-opened page's first content, if it has a source. The backend re-checks the
   * opener's token and whether the page's creator may still read the source. Returns whether the
   * page now has stored state to load (written here or, concurrently, by another server).
   */
  private async initialize(
    room: { workspaceId: string; documentId: string },
    context: unknown,
  ): Promise<boolean> {
    const s = sessionOf(context);
    if (!s) throw refusal('unauthenticated');
    let answer;
    try {
      answer = await this.opts.authorizer.initialContent({
        workspaceId: room.workspaceId,
        documentId: room.documentId,
        accessToken: s.token,
      });
    } catch (e) {
      this.opts.metrics.initializeFailures++;
      if (e instanceof BackendUnavailableError) {
        this.opts.logger.warn(
          { documentId: room.documentId, err: e.message },
          'initial content unavailable',
        );
        throw refusal('unavailable');
      }
      throw e;
    }
    if (answer.kind === 'unauthenticated') throw refusal('unauthenticated');
    if (answer.kind === 'not_found') throw refusal('not-found');
    if (answer.steps[0]?.type === 'NONE') return false;
    const result = await buildInitialUpdate(
      answer.steps,
      async (id) => (await this.opts.store.load(id)).updates,
      this.model,
      this.opts.maxDocumentBytes,
    );
    if ('empty' in result) {
      this.opts.logger.info(
        { documentId: room.documentId, source: answer.steps[0]?.type, because: result.empty },
        'page starts empty',
      );
      return false;
    }
    const wrote = await this.opts.store.initialize(room.documentId, result.update);
    if (wrote) {
      this.opts.metrics.initialized++;
      this.opts.logger.info(
        {
          documentId: room.documentId,
          source: answer.steps[0]?.type,
          bytes: result.update.byteLength,
        },
        'page initialized',
      );
    }
    return true;
  }

  /**
   * Content stored before M8 is never rewritten. If it breaks the rules, a copy of the stored state
   * is kept (once) before anyone can change it, since editors drop what they can't display.
   */
  private async checkStored(documentId: string, updates: Uint8Array[]): Promise<void> {
    const problems = checkStoredState(updates, this.model);
    if (problemCount(problems) === 0) return;
    this.opts.metrics.nonConformingLoads++;
    const backedUp = await this.opts.store.backupOnce(
      documentId,
      Y.mergeUpdates(updates),
      problems,
    );
    this.opts.logger.warn(
      { documentId, problems, backedUp },
      'stored content breaks the content rules (kept as is; backup taken)',
    );
  }

  // ---- internals -----------------------------------------------------------------------------

  private enqueue(st: DocState, work: () => Promise<void>): Promise<void> {
    const run = st.chain.then(work);
    st.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async flush(st: DocState): Promise<void> {
    if (st.gone || st.pending.length === 0) return;
    const batch = st.pending;
    const batchBytes = st.pendingBytes;
    st.pending = [];
    st.pendingBytes = 0;
    // Everything in memory right now is in this batch or already committed.
    const snapshot = Y.encodeSnapshot(Y.snapshot(st.document));
    const stateVector = Y.encodeStateVector(st.document);
    const update = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    const started = performance.now();
    st.writing = batch.length;
    try {
      await this.opts.store.append(st.documentId, update);
    } catch (e) {
      st.writing = 0;
      if (isForeignKeyViolation(e)) {
        this.documentGone(st);
        return;
      }
      st.pending = batch.concat(st.pending);
      st.pendingBytes += batchBytes;
      this.opts.metrics.persistFailures++;
      this.opts.logger.warn(
        {
          documentId: st.documentId,
          updates: st.pending.length,
          err: (e as Error).message,
          retryInMs: st.retryDelay,
        },
        'persist failed; updates kept in memory, not acknowledged',
      );
      this.scheduleRetry(st);
      throw e;
    }
    st.writing = 0;
    this.opts.metrics.persistedIn(performance.now() - started);
    clearTimeout(st.retryTimer);
    st.retryTimer = undefined;
    st.retryDelay = this.retryInitialMs;
    st.rowsSinceSnapshot++;
    st.bytesSinceSnapshot += update.byteLength;
    st.durable = persistedMessage(snapshot, stateVector);
    st.document.broadcastStateless(st.durable);
    if (this.needsCompaction(st)) await this.compact(st);
  }

  private needsCompaction(st: DocState): boolean {
    return (
      st.rowsSinceSnapshot >= this.opts.compactAfterUpdates ||
      st.bytesSinceSnapshot >= this.opts.compactAfterBytes
    );
  }

  /** Never throws: a failed compaction leaves the previous snapshot and log intact. */
  private async compact(st: DocState): Promise<void> {
    if (st.gone) return;
    try {
      const result = await this.opts.store.compact(st.documentId);
      if (result.merged > 0) this.opts.metrics.compactions++;
      st.rowsSinceSnapshot = 0;
      st.bytesSinceSnapshot = 0;
      st.size = result.bytes + st.pendingBytes;
    } catch (e) {
      if (isForeignKeyViolation(e)) return this.documentGone(st);
      this.opts.metrics.compactionFailures++;
      this.opts.logger.warn(
        { documentId: st.documentId, err: (e as Error).message },
        'compaction failed',
      );
    }
  }

  private scheduleRetry(st: DocState): void {
    if (st.retryTimer || st.gone) return;
    const delay = st.retryDelay;
    st.retryDelay = Math.min(delay * 2, this.retryMaxMs);
    st.retryTimer = setTimeout(() => {
      st.retryTimer = undefined;
      const payload = st.lastPayload;
      // Through Hocuspocus, so a document nobody is connected to is unloaded once stored.
      if (payload && this.states.get(st.documentName) === st) {
        void payload.instance.storeDocumentHooks(st.document, payload, true);
      }
    }, delay);
    st.retryTimer.unref();
  }

  /** The document was purged while open: drop what can't be stored and close its connections. */
  private documentGone(st: DocState): void {
    st.gone = true;
    st.pending = [];
    st.pendingBytes = 0;
    clearTimeout(st.retryTimer);
    st.retryTimer = undefined;
    this.opts.logger.info({ documentId: st.documentId }, 'document deleted while open');
    for (const connection of st.document.getConnections()) {
      connection.close({ code: CLOSE_CODES['document-deleted'], reason: 'document-deleted' });
    }
  }
}

function isRefusal(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'reason' in e && 'code' in e && !(e instanceof Error)
  );
}
