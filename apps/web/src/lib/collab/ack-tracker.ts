import * as Y from 'yjs';
import { HeldOrigin } from '../local/held-edits';

/**
 * Which of this tab's own changes the server has committed.
 *
 * Every local Yjs update is kept until a `persisted` acknowledgement's snapshot contains it
 * (`Y.snapshotContainsUpdate`). The snapshot is used rather than the state vector because deleting
 * text doesn't advance the state vector (ARCHITECTURE §4a, "Acknowledgement"). Updates applied by
 * the provider (other people's changes, the server's state) are not ours to save and aren't kept.
 *
 * After a reconnect the provider re-sends whatever the server lacks (Yjs sync); the server stores
 * it and acknowledges, and the same check clears it. Nothing is ever cleared without that check.
 *
 * Phase 6 M2: updates restored from this device's store (`ignoredOrigins`) aren't new changes;
 * those of them made here and not contained in the stored acknowledgement are added with
 * `addPending`, so a page reloaded with unsynced changes shows them pending until the server's
 * acknowledgement covers them.
 */
export type Edit = {
  /** The session it was made in ('' where that isn't known): edits of two are never sent together. */
  readonly by: string;
  readonly update: Uint8Array;
  /** Taken over from another tab (M5): owed too, but not made here. */
  readonly taken: boolean;
  /** It went out on the current connection, and the server hasn't confirmed it. */
  sent: boolean;
};

export const merge = (edits: readonly Edit[]): Uint8Array | null =>
  edits.length === 0
    ? null
    : edits.length === 1
      ? edits[0]!.update
      : Y.mergeUpdates(edits.map((e) => e.update));

export class AckTracker {
  /** In the order they were applied here: none builds on a later one. */
  private list: Edit[] = [];
  private oldestPendingAt: number | undefined;
  /** Edits the server has now confirmed. */
  onSaved: (updates: readonly Uint8Array[]) => void = () => {};

  constructor(
    private readonly doc: Y.Doc,
    /** The origin the provider applies remote updates with (the provider itself). */
    private readonly remoteOrigin: unknown,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
    private readonly ignoredOrigins: readonly unknown[] = [],
    /** Who makes the edits of this session (see `Edit.by`). */
    private readonly own = '',
  ) {
    doc.on('update', this.onUpdate);
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this.remoteOrigin || this.ignoredOrigins.includes(origin)) return;
    if (origin instanceof HeldOrigin) return; // `addPending` says whose they are
    this.push([update], this.own, false);
  };

  /** Changes made earlier (restored from this device) that still await the server. */
  addPending(updates: readonly Uint8Array[], by = this.own): void {
    if (updates.length > 0) this.push(updates, by, false);
  }

  /** An unconfirmed edit of another tab that this one owes the server as well. */
  takeOver(update: Uint8Array, by = ''): void {
    this.push([update], by, true);
  }

  private push(updates: readonly Uint8Array[], by: string, taken: boolean): void {
    if (this.count === 0) this.oldestPendingAt = this.now();
    for (const update of updates) this.list.push({ by, update, taken, sent: false });
    // Keep memory flat during long offline sessions: one merged update says the same thing. Only
    // neighbours alike in everything: whose edit it is, and whether it was sent, is never blurred.
    if (this.list.length > 64) {
      const merged: Edit[][] = [];
      for (const e of this.list) {
        const l = merged.at(-1)?.[0];
        if (l && l.by === e.by && l.taken === e.taken && l.sent === e.sent) merged.at(-1)!.push(e);
        else merged.push([e]);
      }
      this.list = merged.map((run) =>
        run.length === 1
          ? run[0]!
          : { ...run[0]!, update: Y.mergeUpdates(run.map((e) => e.update)) },
      );
    }
    this.onChange();
  }

  /** Applies a `persisted` acknowledgement (base64 snapshot). Returns how many updates it cleared. */
  acknowledge(snapshotBase64: string): number {
    let snapshot: Y.Snapshot;
    try {
      snapshot = Y.decodeSnapshot(base64ToBytes(snapshotBase64));
    } catch {
      return 0; // a malformed acknowledgement acknowledges nothing
    }
    const saved = this.list.filter((e) => Y.snapshotContainsUpdate(snapshot, e.update));
    if (saved.length === 0) return 0;
    this.list = this.list.filter((e) => !saved.includes(e));
    this.oldestPendingAt = this.count === 0 ? undefined : this.now();
    this.onSaved(saved.map((e) => e.update));
    this.onChange();
    return saved.length;
  }

  /** Every edit the server hasn't confirmed, in the order applied. */
  get edits(): readonly Edit[] {
    return this.list;
  }

  /** Everything not yet acknowledged, as one update; null when nothing is. */
  pendingUpdate(): Uint8Array | null {
    return merge(this.list);
  }

  /** As `pendingUpdate`, only what was made in this session, restored or handed to it. */
  ownUpdate(): Uint8Array | null {
    return merge(this.list.filter((e) => !e.taken));
  }

  /** What was taken over from other tabs, one by one. */
  get takenOver(): readonly Uint8Array[] {
    return this.list.filter((e) => e.taken).map((e) => e.update);
  }

  /** Local changes not yet acknowledged as committed. */
  get count(): number {
    return this.list.length;
  }

  /** How long the oldest unacknowledged change has waited (0 when none). */
  waitingMs(): number {
    return this.oldestPendingAt === undefined ? 0 : this.now() - this.oldestPendingAt;
  }

  destroy(): void {
    this.doc.off('update', this.onUpdate);
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
