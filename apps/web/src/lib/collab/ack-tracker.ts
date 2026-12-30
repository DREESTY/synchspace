import * as Y from 'yjs';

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
export class AckTracker {
  private pending: Uint8Array[] = [];
  /** Unconfirmed edits taken over from another tab (M5): owed too, but not made here. */
  private theirs: Uint8Array[] = [];
  private oldestPendingAt: number | undefined;

  constructor(
    private readonly doc: Y.Doc,
    /** The origin the provider applies remote updates with (the provider itself). */
    private readonly remoteOrigin: unknown,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
    private readonly ignoredOrigins: readonly unknown[] = [],
  ) {
    doc.on('update', this.onUpdate);
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this.remoteOrigin || this.ignoredOrigins.includes(origin)) return;
    this.push([update]);
  };

  /** Changes made here earlier (restored from this device) that still await the server. */
  addPending(updates: readonly Uint8Array[]): void {
    if (updates.length > 0) this.push(updates);
  }

  /** An unconfirmed edit of another tab that this one is about to send as well. */
  takeOver(update: Uint8Array): void {
    if (this.count === 0) this.oldestPendingAt = this.now();
    this.theirs.push(update);
    this.onChange();
  }

  private push(updates: readonly Uint8Array[]): void {
    if (this.count === 0) this.oldestPendingAt = this.now();
    this.pending.push(...updates);
    // Keep memory flat during long offline sessions: one merged update says the same thing.
    if (this.pending.length > 64) this.pending = [Y.mergeUpdates(this.pending)];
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
    const before = this.count;
    const waits = (u: Uint8Array) => !Y.snapshotContainsUpdate(snapshot, u);
    this.pending = this.pending.filter(waits);
    this.theirs = this.theirs.filter(waits);
    const cleared = before - this.count;
    if (this.count === 0) this.oldestPendingAt = undefined;
    else if (cleared > 0) this.oldestPendingAt = this.now();
    if (cleared > 0) this.onChange();
    return cleared;
  }

  /** Everything not yet acknowledged, as one update; null when nothing is. */
  pendingUpdate(): Uint8Array | null {
    return this.count === 0 ? null : Y.mergeUpdates([...this.pending, ...this.theirs]);
  }

  /** As `pendingUpdate`, only what was made in this session or handed to it. */
  ownUpdate(): Uint8Array | null {
    return this.pending.length === 0 ? null : Y.mergeUpdates(this.pending);
  }

  /** What was taken over from other tabs, one by one. */
  get takenOver(): readonly Uint8Array[] {
    return this.theirs;
  }

  /** Local changes not yet acknowledged as committed. */
  get count(): number {
    return this.pending.length + this.theirs.length;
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
