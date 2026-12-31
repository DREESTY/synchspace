import * as Y from 'yjs';
import type { LocalUserStore } from './user-store';

/**
 * Edits whose session ended before they were stored on this device or by the server (Phase 6 M3):
 * no IndexedDB, a full disk, a write still queued. They stay in this tab's memory, under the user
 * who made them, and are only ever handed back to that user's own store or session. Nothing shows
 * them meanwhile; the browser asks before the tab closes.
 */
export type Entry = {
  workspaceId: string;
  docId: string;
  update: Uint8Array;
  /** The same edits, kept apart by the session that made them (M5). */
  parts: readonly HeldPart[];
  /**
   * Known never to have been stored on this device: no other tab can have had these edits, so
   * none can have had them refused. False until that is certain.
   */
  onlyHere: boolean;
  /** The earlier edits merged into these, if any, are `onlyHere` too. */
  readonly rest: Entry | undefined;
};

export type HeldPart = { by: string; update: Uint8Array };

/** The origin of edits handed back to a page: whose they are, so that they are stored as theirs. */
export class HeldOrigin {
  constructor(readonly by: string) {}
}

export class HeldEdits {
  private readonly byUser = new Map<string, Map<string, Entry>>();
  private readonly listeners = new Set<() => void>();
  private warning = false;

  private readonly beforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = '';
  };

  private changed() {
    if (typeof window !== 'undefined' && this.warning !== this.any()) {
      this.warning = this.any();
      if (this.warning) window.addEventListener('beforeunload', this.beforeUnload);
      else window.removeEventListener('beforeunload', this.beforeUnload);
    }
    for (const l of [...this.listeners]) l();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Some edits exist only in this tab. */
  any = (): boolean => this.byUser.size > 0;

  /** Keeps `update`; resolves the entry to pass to `release` once it is safe elsewhere. */
  hold(
    userId: string,
    workspaceId: string,
    docId: string,
    update: Uint8Array,
    parts: readonly HeldPart[] = [{ by: '', update }],
  ): Entry {
    let docs = this.byUser.get(userId);
    if (!docs) this.byUser.set(userId, (docs = new Map()));
    const prev = docs.get(docId);
    const entry: Entry = {
      workspaceId,
      docId,
      update: prev ? Y.mergeUpdates([prev.update, update]) : update,
      parts: [...(prev?.parts ?? []), ...parts],
      onlyHere: false,
      rest: prev,
    };
    docs.set(docId, entry);
    this.changed();
    return entry;
  }

  /** Writing this entry's edits failed, and none of them had been stored before. */
  neverStored(entry: Entry): void {
    entry.onlyHere = entry.rest?.onlyHere ?? true;
  }

  /** What is held for this page, without taking it. */
  peek(userId: string, docId: string): Entry | undefined {
    return this.byUser.get(userId)?.get(docId);
  }

  /** Lets go of exactly this entry (a newer one for the same page stays). */
  release(userId: string, entry: Entry): void {
    const docs = this.byUser.get(userId);
    if (docs?.get(entry.docId) !== entry) return;
    docs.delete(entry.docId);
    if (docs.size === 0) this.byUser.delete(userId);
    this.changed();
  }

  /** Hands a page's edits to that user's own session, which is then responsible for them. */
  take(userId: string, docId: string): Uint8Array | null {
    const entry = this.byUser.get(userId)?.get(docId);
    if (!entry) return null;
    this.release(userId, entry);
    return entry.update;
  }

  /** The user agreed to discard them (sign-out with unsynced changes). */
  discard(userId: string): void {
    if (this.byUser.delete(userId)) this.changed();
  }

  /** Moves this store's own user's edits into it; what can't be written stays held. */
  async storeInto(store: LocalUserStore): Promise<void> {
    for (const entry of [...(this.byUser.get(store.userId)?.values() ?? [])]) {
      const before = entry.onlyHere;
      entry.onlyHere = false; // while it is being written, and once it is
      let written = false;
      try {
        const { docId, workspaceId } = entry;
        for (const { by, update } of entry.parts) {
          const r = await store.appendUpdate(docId, workspaceId, update, true, null, {
            partial: true,
            by,
          });
          written = true;
          // Refused meanwhile (another tab): kept for their owner, not as a copy of the page.
          if (r.outcome === 'refused')
            await store.refuse(docId, {
              reason: r.reason,
              workspaceId,
              pending: update,
              onlyPending: true,
            });
        }
      } catch (e) {
        if (!written) entry.onlyHere = before;
        throw e;
      }
      this.release(store.userId, entry);
    }
  }
}

export const heldEdits = new HeldEdits();
