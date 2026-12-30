import { useCallback, useEffect, useState } from 'react';
import { localData } from './local-data';
import { tabSetAside } from './tab-set-aside';
import type { SetAsideDoc } from './user-store';

/**
 * The signed-in user's refused edits, for the recovery panel (Phase 6 M4): those stored on this
 * device and those only this tab could keep. Read only through that user's own store, which opens
 * for no one else (`LocalData.storeFor`).
 */
export type SetAsideEntry = SetAsideDoc & { onlyInTab: boolean };

const CHANNEL = 'syncspace-set-aside';
const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;

const notify = () => {
  for (const l of [...listeners]) l();
};

/** Something was set aside or deleted here: this tab and the others look again. */
export function announceSetAside(): void {
  notify();
  if (typeof BroadcastChannel === 'undefined') return;
  // Only "look again": no page, no user, no content.
  if (channel) channel.postMessage('changed');
  else {
    const once = new BroadcastChannel(CHANNEL);
    once.postMessage('changed');
    once.close();
  }
}

export function subscribeSetAside(listener: () => void): () => void {
  listeners.add(listener);
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = notify;
  }
  const offTab = tabSetAside.subscribe(listener);
  return () => {
    offTab();
    listeners.delete(listener);
    if (listeners.size > 0) return;
    channel?.close();
    channel = null;
  };
}

export async function listSetAside(userId: string): Promise<SetAsideEntry[]> {
  const store = await localData.storeFor(userId, { create: false });
  const stored = store ? await store.listSetAside() : [];
  return [
    ...tabSetAside.list(userId).map((e) => ({ ...e, onlyInTab: true })),
    ...stored.map((e) => ({ ...e, onlyInTab: false })),
  ].sort((a, b) => b.at - a.at);
}

/** Deletes one for good. Only ever called for its owner's confirmed choice. */
export async function dismissSetAside(userId: string, entry: SetAsideEntry): Promise<void> {
  if (entry.onlyInTab) tabSetAside.dismiss(userId, entry.id);
  else {
    const store = await localData.storeFor(userId, { create: false });
    await store?.dismissSetAside(entry.id);
  }
  announceSetAside();
}

export type SetAsideState = {
  entries: SetAsideEntry[];
  /** They could not be read (they are still there). */
  failed: boolean;
};
const NOTHING: SetAsideState = { entries: [], failed: false };

export function useSetAside(userId: string | null): SetAsideState & { reload: () => void } {
  // Kept with the user it was read for: never shown for one render to the next user.
  const [state, setState] = useState<SetAsideState & { of: string | null }>({
    ...NOTHING,
    of: null,
  });
  const [round, setRound] = useState(0);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  useEffect(() => subscribeSetAside(reload), [reload]);
  useEffect(() => {
    if (!userId) return;
    let live = true;
    listSetAside(userId).then(
      (entries) => live && setState({ entries, failed: false, of: userId }),
      () =>
        live &&
        setState((s) => ({
          entries: s.of === userId ? s.entries : tabOnly(userId),
          failed: true,
          of: userId,
        })),
    );
    return () => {
      live = false;
    };
  }, [userId, round]);
  const { entries, failed } = userId !== null && state.of === userId ? state : NOTHING;
  return { entries, failed, reload };
}

const tabOnly = (userId: string): SetAsideEntry[] =>
  tabSetAside.list(userId).map((e) => ({ ...e, onlyInTab: true }));
