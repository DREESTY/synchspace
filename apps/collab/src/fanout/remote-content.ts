import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import type { Rejection, Verdict } from '../content/validate-update.js';

/**
 * Content received from other collab instances (Phase 5 M2c; docs/PHASE_5_FANOUT_SPEC_DRAFT.md
 * §4.3): validated before it can touch the document, deferred while it refers to content not yet
 * here, and never applied when a rule refuses it.
 *
 * - **Valid** (`ok`): applied at once.
 * - **`unknown-parent`, or a held part** (`ok` + `held`: it reaches past a gap in a client's
 *   clocks): it waits. A held part is never applied from a peer: Yjs would keep it pending,
 *   unchecked, and send it on to browsers and peers (review D2). Updates from different instances aren't ordered, so a reference to a
 *   third instance's item can arrive first. A sender's later updates for the same document queue
 *   behind its waiting one, unchecked until their turn (one sender's order is kept, as Redis
 *   keeps it). The update is kept *as bytes, outside the document*
 *   (so Yjs doesn't hold it as pending either) and re-validated after every update applied here.
 *   Strict caps on entries, bytes per document / sender / instance and age; past them the queue
 *   is dropped and the document asks its peers for a catch-up (`SYNC_REQUEST`), whose answer
 *   brings the same content, complete.
 * - **`malformed`** can depend on what this instance holds (an overlap with an item it has
 *   collected), so it is no proof of malice: the update is dropped and the document asks its
 *   peers for a catch-up, never quarantining (review D1).
 * - **Anything else a rule refuses** (`unknown-node`, `invalid-mark`, …) is a security event: an
 *   honest peer validated its content already. The message is dropped and its sender
 *   **quarantined** for `quarantineMs`: its messages are dropped meanwhile. Sender ids are not
 *   secret, so a key holder can get an honest instance quarantined; the time limit bounds that
 *   (review D4).
 *
 * Determinism: a refusal depends only on the update and the items it references, never on this
 * instance's state (sizes, timing), so instances can't diverge for good. CPU: re-checks of all
 * documents share `passBudgetMs` per event-loop turn (review D8); a document over budget for
 * `overBudgetMs` drops its queue.
 */

export interface RemoteLimits {
  maxEntriesPerDocument: number;
  maxBytesPerDocument: number;
  maxBytesPerSender: number;
  maxBytesTotal: number;
  maxAgeMs: number;
  passBudgetMs: number;
  overBudgetMs: number;
  maxQuarantined: number;
  quarantineMs: number;
}

export const DEFAULT_REMOTE_LIMITS: RemoteLimits = {
  maxEntriesPerDocument: 256,
  maxBytesPerDocument: 8 * 1024 * 1024,
  maxBytesPerSender: 16 * 1024 * 1024,
  maxBytesTotal: 64 * 1024 * 1024,
  maxAgeMs: 10_000,
  passBudgetMs: 20,
  overBudgetMs: 5_000,
  maxQuarantined: 1_024,
  quarantineMs: 5 * 60_000,
};

export type ReceiveResult =
  'applied' | 'deferred' | 'duplicate' | 'refused' | 'dropped' | 'apply-failed';

/** Why a document's deferral queue was dropped (it then asks its peers for a catch-up). */
export type DropReason =
  'sender' | 'entries' | 'bytes' | 'total' | 'expired' | 'over-budget' | 'malformed';

export interface RemoteContentOptions {
  validate: (doc: Y.Doc, update: Uint8Array) => Verdict;
  /** Applies a validated update with the fan-out origin. Throws on a Yjs failure. */
  apply: (room: string, doc: Y.Doc, update: Uint8Array) => void;
  /** The document's queue was dropped: ask peers for what it lacks (rate-limited by the caller). */
  requestSync: (room: string, reason: DropReason) => void;
  /** A sender was quarantined (security event): the caller logs and alerts. */
  onQuarantine: (sender: string, reason: Rejection, room: string) => void;
  /** Monotonic milliseconds. */
  now: () => number;
  limits?: Partial<RemoteLimits>;
  /** Each validation's duration, for the `fanout_validate_ms` figures. */
  onValidate?: (ms: number) => void;
  /** Runs `fn` at the next event-loop turn (default `setImmediate`): resets the shared budget. */
  nextTurn?: (fn: () => void) => void;
}

/** What to do with an update, from its verdict. */
type Fate =
  | { kind: 'apply' }
  | { kind: 'wait' }
  | { kind: 'structural' }
  | { kind: 'rule'; reason: Rejection };

interface Entry {
  sender: string;
  /** A catch-up diff: complete, so it never waits behind its sender's earlier updates. */
  complete: boolean;
  update: Uint8Array;
  hash: string;
  at: number;
}

interface DocQueue {
  doc: Y.Doc;
  entries: Entry[];
  bytes: number;
  hashes: Set<string>;
  /** When passes started running over budget without a break (undefined: within budget). */
  overBudgetSince: number | undefined;
}

export class RemoteContent {
  private readonly limits: RemoteLimits;
  private readonly queues = new Map<string, DocQueue>();
  private readonly senderBytes = new Map<string, number>();
  /** Sender → until when (monotonic ms) its messages are dropped. */
  private readonly quarantine = new Map<string, number>();
  private totalBytes = 0;
  /** Re-check time spent in this event-loop turn, all documents together. */
  private turnSpent = 0;
  private turnResetScheduled = false;

  constructor(private readonly opts: RemoteContentOptions) {
    this.limits = { ...DEFAULT_REMOTE_LIMITS, ...opts.limits };
  }

  isQuarantined(sender: string): boolean {
    const until = this.quarantine.get(sender);
    if (until === undefined) return false;
    if (this.opts.now() < until) return true;
    this.quarantine.delete(sender);
    return false;
  }

  /**
   * One update from `sender` for the open document `room`. The caller has already dropped
   * messages of quarantined senders ({@link isQuarantined}).
   */
  receive(
    room: string,
    doc: Y.Doc,
    sender: string,
    update: Uint8Array,
    opts: { complete?: boolean } = {},
  ): ReceiveResult {
    const complete = opts.complete === true;
    // One sender's updates stay in its order: behind one of its own that waits, a later one waits
    // too (applied first, it could leave the earlier one a gap Yjs holds, which the content rules
    // then refuse as malformed when the earlier one is re-checked). A catch-up diff is exempt: it
    // holds everything its sender has beyond our state vector, so it never leaves such a gap, and
    // it is often what the waiting update needs (second review, R1).
    if (!complete && this.queues.get(room)?.entries.some((e) => e.sender === sender)) {
      // Still checked now for what doesn't depend on order: content a rule forbids is refused
      // (and its sender quarantined) at once, not after the wait. Structural verdicts wait.
      const early = this.fate(doc, update);
      if (early.kind === 'rule') {
        this.quarantineSender(sender, early.reason, room);
        return 'refused';
      }
      return this.defer(room, doc, sender, update, false);
    }
    const fate = this.fate(doc, update);
    switch (fate.kind) {
      case 'apply':
        // The caller re-checks the room's deferred updates (coalesced: once per turn).
        return this.applySafely(room, doc, update) ? 'applied' : 'apply-failed';
      case 'wait':
        return this.defer(room, doc, sender, update, complete);
      case 'structural':
        this.opts.requestSync(room, 'malformed');
        return 'dropped';
      case 'rule':
        this.quarantineSender(sender, fate.reason, room);
        return 'refused';
    }
  }

  /**
   * Re-validates the document's deferred updates (call after something was applied there).
   * Applying one can unlock another, so it repeats while progress is made, within the budget.
   * Returns true when the budget ran out with entries left: the caller re-checks next turn.
   */
  recheck(room: string, doc: Y.Doc): boolean {
    const q = this.queues.get(room);
    if (!q) return false;
    const started = this.opts.now();
    const budget = this.limits.passBudgetMs - this.turnSpent;
    let progress = true;
    let overBudget = budget <= 0;
    while (!overBudget && progress && q.entries.length > 0) {
      progress = false;
      /** Senders with an earlier entry still waiting in this pass: their later ones wait too. */
      const blocked = new Set<string>();
      for (let i = 0; i < q.entries.length;) {
        if (this.opts.now() - started > budget) {
          overBudget = true;
          break;
        }
        // (A quarantined sender's entries are gone: quarantine removes them at once.)
        const e = q.entries[i]!;
        if (!e.complete && blocked.has(e.sender)) {
          i++;
          continue;
        }
        const fate = this.fate(doc, e.update);
        if (fate.kind === 'wait') {
          if (!e.complete) blocked.add(e.sender);
          i++;
          continue;
        }
        this.removeAt(q, i);
        if (fate.kind === 'apply') {
          if (this.applySafely(room, doc, e.update)) progress = true;
        } else if (fate.kind === 'rule') {
          // Refused now that its parent is here: same as refusing it on arrival.
          this.quarantineSender(e.sender, fate.reason, room);
        } else {
          this.opts.requestSync(room, 'malformed');
        }
      }
    }
    this.spend(this.opts.now() - started);
    if (q.entries.length === 0) {
      this.queues.delete(room);
      return false;
    }
    if (!overBudget) {
      q.overBudgetSince = undefined;
      return false;
    }
    q.overBudgetSince ??= started;
    if (this.opts.now() - q.overBudgetSince >= this.limits.overBudgetMs) {
      this.drop(room, 'over-budget');
      return false;
    }
    return true;
  }

  /** Drops entries older than the age limit (call periodically); their documents ask for sync. */
  expire(): void {
    const now = this.opts.now();
    for (const [room, q] of [...this.queues]) {
      if (q.entries.some((e) => now - e.at > this.limits.maxAgeMs)) this.drop(room, 'expired');
    }
  }

  /** The document was unloaded: forget its queue. */
  forget(room: string): void {
    const q = this.queues.get(room);
    if (!q) return;
    for (const e of q.entries) this.releaseBytes(e);
    this.queues.delete(room);
  }

  /** Whether the room has updates waiting for their parents. */
  pending(room: string): number {
    return this.queues.get(room)?.entries.length ?? 0;
  }

  stats(): { entries: number; bytes: number; documents: number; quarantined: number } {
    let entries = 0;
    for (const q of this.queues.values()) entries += q.entries.length;
    return {
      entries,
      bytes: this.totalBytes,
      documents: this.queues.size,
      quarantined: this.quarantine.size,
    };
  }

  // ---- internals -------------------------------------------------------------------------------

  private fate(doc: Y.Doc, update: Uint8Array): Fate {
    const v = this.check(doc, update);
    if (v.ok) {
      // A held part, or deletions of items not here yet: Yjs would keep either pending, unchecked
      // and forwarded (review D2; second review R3). Wait until what they refer to is here.
      return v.held || deletesAhead(doc, update) ? { kind: 'wait' } : { kind: 'apply' };
    }
    if (v.reason === 'unknown-parent') return { kind: 'wait' };
    if (v.reason === 'malformed') return { kind: 'structural' };
    return { kind: 'rule', reason: v.reason };
  }

  private spend(ms: number): void {
    this.turnSpent += ms;
    if (this.turnResetScheduled) return;
    this.turnResetScheduled = true;
    (this.opts.nextTurn ?? setImmediate)(() => {
      this.turnResetScheduled = false;
      this.turnSpent = 0;
    });
  }

  private check(doc: Y.Doc, update: Uint8Array): Verdict {
    const t = this.opts.now();
    const verdict = this.opts.validate(doc, update);
    this.opts.onValidate?.(this.opts.now() - t);
    return verdict;
  }

  private applySafely(room: string, doc: Y.Doc, update: Uint8Array): boolean {
    try {
      this.opts.apply(room, doc, update);
      return true;
    } catch {
      return false;
    }
  }

  private defer(
    room: string,
    doc: Y.Doc,
    sender: string,
    update: Uint8Array,
    complete: boolean,
  ): ReceiveResult {
    const bytes = update.byteLength;
    let q = this.queues.get(room);
    const hash = createHash('sha256').update(update).digest('base64');
    if (q?.hashes.has(hash)) return 'duplicate';
    // One sender can't take more than its share of the instance's deferral memory.
    // Its update is lost here, so the document asks its peers (rate-limited by the caller).
    if ((this.senderBytes.get(sender) ?? 0) + bytes > this.limits.maxBytesPerSender) {
      this.opts.requestSync(room, 'sender');
      return 'dropped';
    }
    if (q) {
      if (q.entries.length + 1 > this.limits.maxEntriesPerDocument) {
        this.drop(room, 'entries');
        return 'dropped';
      }
      if (q.bytes + bytes > this.limits.maxBytesPerDocument) {
        this.drop(room, 'bytes');
        return 'dropped';
      }
    } else if (bytes > this.limits.maxBytesPerDocument) {
      this.opts.requestSync(room, 'bytes');
      return 'dropped';
    }
    // The instance's whole deferral memory: make room by dropping the oldest document queues.
    while (this.totalBytes + bytes > this.limits.maxBytesTotal && this.queues.size > 0) {
      this.drop(this.oldestQueue(), 'total');
    }
    if (this.totalBytes + bytes > this.limits.maxBytesTotal) {
      this.opts.requestSync(room, 'total');
      return 'dropped';
    }
    q = this.queues.get(room);
    if (!q) {
      q = { doc, entries: [], bytes: 0, hashes: new Set(), overBudgetSince: undefined };
      this.queues.set(room, q);
    }
    q.entries.push({ sender, complete, update, hash, at: this.opts.now() });
    q.hashes.add(hash);
    q.bytes += bytes;
    this.totalBytes += bytes;
    this.senderBytes.set(sender, (this.senderBytes.get(sender) ?? 0) + bytes);
    return 'deferred';
  }

  /** The queue whose first entry is oldest (queues are never empty: emptied ones are deleted). */
  private oldestQueue(): string {
    let oldest = '';
    let at = Number.POSITIVE_INFINITY;
    for (const [room, q] of this.queues) {
      const first = q.entries[0]!.at;
      if (first < at) {
        at = first;
        oldest = room;
      }
    }
    return oldest;
  }

  private drop(room: string, reason: DropReason): void {
    this.forget(room);
    this.opts.requestSync(room, reason);
  }

  private removeAt(q: DocQueue, i: number): void {
    const e = q.entries.splice(i, 1)[0]!;
    q.hashes.delete(e.hash);
    q.bytes -= e.update.byteLength;
    this.releaseBytes(e);
  }

  private releaseBytes(e: Entry): void {
    const bytes = e.update.byteLength;
    this.totalBytes -= bytes;
    const left = this.senderBytes.get(e.sender)! - bytes; // set for every queued entry
    if (left > 0) this.senderBytes.set(e.sender, left);
    else this.senderBytes.delete(e.sender);
  }

  private quarantineSender(sender: string, reason: Rejection, room: string): void {
    if (!this.isQuarantined(sender)) {
      if (this.quarantine.size >= this.limits.maxQuarantined) {
        // Bounded: the oldest entry goes (that sender id is long gone, or it would keep trying).
        this.quarantine.delete(this.quarantine.keys().next().value!);
      }
      this.quarantine.set(sender, this.opts.now() + this.limits.quarantineMs);
      this.opts.onQuarantine(sender, reason, room);
    }
    for (const [r, q] of [...this.queues]) {
      for (let i = q.entries.length - 1; i >= 0; i--) {
        if (q.entries[i]!.sender === sender) this.removeAt(q, i);
      }
      if (q.entries.length === 0) this.queues.delete(r);
    }
  }
}

/**
 * Whether the update deletes clocks that neither the document nor the update itself has: Yjs keeps
 * such deletions pending and applies them when the items arrive, deleting content it never saw.
 */
export function deletesAhead(doc: Y.Doc, update: Uint8Array): boolean {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return false; // only after a verdict of `ok`, which decoded it already (stubbed in tests)
  }
  const { structs, ds } = decoded;
  if (ds.clients.size === 0) return false;
  const ends = new Map<number, number>();
  for (const s of structs) {
    ends.set(s.id.client, Math.max(ends.get(s.id.client) ?? 0, s.id.clock + s.length));
  }
  for (const [client, ranges] of ds.clients) {
    const have = Math.max(Y.getState(doc.store, client), ends.get(client) ?? 0);
    if (ranges.some((r) => r.clock + r.len > have)) return true;
  }
  return false;
}
