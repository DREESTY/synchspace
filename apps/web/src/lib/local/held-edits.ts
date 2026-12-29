import * as Y from 'yjs';
import type { LocalUserStore } from './user-store';

/**
 * Edits whose session ended before they were stored on this device or by the server (Phase 6 M3):
 * no IndexedDB, a full disk, a write still queued. They stay in this tab's memory, under the user
 * who made them, and are only ever handed back to that user's own store or session. Nothing shows
 * them meanwhile; the browser asks before the tab closes.
 */
type Entry = { workspaceId: string; docId: string; update: Uint8Array };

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
  hold(userId: string, workspaceId: string, docId: string, update: Uint8Array): Entry {
    let docs = this.byUser.get(userId);
    if (!docs) this.byUser.set(userId, (docs = new Map()));
    const prev = docs.get(docId);
    const entry: Entry = {
      workspaceId,
      docId,
      update: prev ? Y.mergeUpdates([prev.update, update]) : update,
    };
    docs.set(docId, entry);
    this.changed();
    return entry;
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
      await store.appendUpdate(entry.docId, entry.workspaceId, entry.update, true);
      this.release(store.userId, entry);
    }
  }
}

export const heldEdits = new HeldEdits();
