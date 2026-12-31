import type { Snapshot } from 'yjs';
import { editsOf, refusedBefore, type Refusal, type RefusalReason } from './refused';
import type { SetAsideDoc } from './user-store';

/**
 * Refused edits this device could not store (no IndexedDB, a full disk): they stay in this tab's
 * memory, under the user who made them, until that user deletes them or agrees to discard them at
 * sign-out (Phase 6 M4). They are only ever listed for that user and never sent; the browser asks
 * before the tab closes.
 */
export class TabSetAside {
  private readonly byUser = new Map<string, SetAsideDoc[]>();
  private readonly refusals = new Map<string, Refusal[]>();
  private readonly listeners = new Set<() => void>();
  private next = 1;
  private warning = false;

  private readonly beforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = '';
  };

  private changed() {
    const any = this.byUser.size > 0;
    if (typeof window !== 'undefined' && this.warning !== any) {
      this.warning = any;
      if (any) window.addEventListener('beforeunload', this.beforeUnload);
      else window.removeEventListener('beforeunload', this.beforeUnload);
    }
    for (const l of [...this.listeners]) l();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  add(userId: string, entry: Omit<SetAsideDoc, 'id'>, update: Uint8Array): void {
    const id = `tab:${this.next++}`;
    this.byUser.set(userId, [{ ...entry, id }, ...(this.byUser.get(userId) ?? [])]);
    const key = `${userId}/${entry.pageId}`;
    this.refusals.set(key, [
      ...(this.refusals.get(key) ?? []),
      { at: entry.at, reason: entry.reason, edits: editsOf(update) },
    ]);
    this.changed();
  }

  list(userId: string): SetAsideDoc[] {
    return this.byUser.get(userId) ?? [];
  }

  refusedBefore(
    userId: string,
    pageId: string,
    pending: Uint8Array,
    since: number,
    ack?: Snapshot | null,
  ): RefusalReason | null {
    return refusedBefore(this.refusals.get(`${userId}/${pageId}`) ?? [], pending, since, ack);
  }

  /** The owner deleted it. */
  dismiss(userId: string, id: string): void {
    const left = this.list(userId).filter((e) => e.id !== id);
    if (left.length > 0) this.byUser.set(userId, left);
    else this.byUser.delete(userId);
    this.changed();
  }

  /** The user agreed to discard everything unsaved (sign-out). */
  discard(userId: string): void {
    if (this.byUser.delete(userId)) this.changed();
  }
}

export const tabSetAside = new TabSetAside();
