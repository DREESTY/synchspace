import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { getAccessToken } from '../auth/token-store';
import { isPageOpen } from '../collab/session';
import { documentApi } from '../documents/api';
import { docKeys } from '../documents/hooks';
import { getConnectivity, subscribeConnectivity } from '../net/connectivity';
import { keys } from '../workspaces/hooks';
import { localData } from './local-data';
import { revalidateLocalCopies, type RevalidateResult } from './revalidate';
import { announceSetAside } from './set-aside';

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

const requests = new Set<() => void>();
/** The server just said a page or workspace is gone: check this device's copies now. */
export function requestRevalidation(): void {
  for (const r of [...requests]) r();
}

/** One tab at a time where the browser can tell; elsewhere they repeat harmless work. */
async function oneTab<T>(userId: string, run: () => Promise<T>): Promise<T | null> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return run();
  return locks.request(`syncspace-revalidate:${userId}`, () => run());
}

/**
 * Checks this device's copies with the server when the app starts, each time it is back online
 * (the session confirmed), and when the server says something is gone. Tries again later what
 * could not be asked.
 */
export function useRevalidation(userId: string | null): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!userId) return;
    let live = true;
    let running = false;
    let again = false;
    let retry = FIRST_RETRY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const isCurrent = () =>
      live && getConnectivity() === 'online' && getAccessToken()?.userId === userId;

    const apply = (r: RevalidateResult) => {
      if (r.setAside) announceSetAside();
      for (const p of r.lostPages)
        qc.removeQueries({ queryKey: docKeys.detail(p.workspaceId, p.docId), type: 'inactive' });
      for (const ws of r.lostWorkspaces)
        qc.removeQueries({ queryKey: docKeys.all(ws), type: 'inactive' });
      if (r.lostWorkspaces.length > 0) void qc.invalidateQueries({ queryKey: keys.workspaces });
      for (const ws of new Set(r.lostPages.map((p) => p.workspaceId)))
        if (!r.lostWorkspaces.includes(ws))
          void qc.invalidateQueries({ queryKey: docKeys.all(ws) });
    };

    const run = async () => {
      if (running) {
        again = true;
        return;
      }
      if (!isCurrent()) return; // back online, it is asked again
      running = true;
      clearTimeout(timer);
      let complete = false;
      try {
        const r = await oneTab(userId, async () => {
          const store = await localData.storeFor(userId, { create: false });
          if (!store) return null;
          return revalidateLocalCopies({
            store,
            fetchPage: (ws, doc) => documentApi.get(ws, doc),
            isOpen: isPageOpen,
            isCurrent,
          });
        });
        complete = r?.complete ?? true;
        if (r && live) apply(r);
      } catch {
        // The store closed or failed (reported there): nothing was deleted on a guess.
      } finally {
        running = false;
      }
      if (!live) return;
      if (again) {
        again = false;
        void run();
        return;
      }
      if (complete) retry = FIRST_RETRY_MS;
      else {
        timer = setTimeout(() => void run(), retry);
        retry = Math.min(retry * 2, MAX_RETRY_MS);
      }
    };

    const request = () => void run();
    request();
    requests.add(request);
    const off = subscribeConnectivity(() => {
      if (getConnectivity() === 'online') request();
    });
    return () => {
      live = false;
      clearTimeout(timer);
      requests.delete(request);
      off();
    };
  }, [userId, qc]);
}
