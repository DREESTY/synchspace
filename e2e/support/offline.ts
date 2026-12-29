import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test';

/** Shared by the offline specs (Phase 6): losing the network, and what is stored on the device. */

/** Cuts and restores the page's connection to the collaboration server. */
export async function collabLink(ctx: BrowserContext) {
  let cut = false;
  const live = new Set<WebSocketRoute>();
  await ctx.routeWebSocket(/ws:\/\/localhost:1234/, (ws) => {
    if (cut) return void ws.close();
    live.add(ws);
    ws.connectToServer();
  });
  return {
    async cut() {
      cut = true;
      for (const r of live) await r.close();
      live.clear();
    },
    restore() {
      cut = false;
    },
  };
}

/** The `online` event: the page reconnects at once instead of waiting for its backoff. */
export async function backOnline(page: Page) {
  await page.context().setOffline(true);
  await page.context().setOffline(false);
}

export const localDbs = (page: Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases())
      .map((d) => d.name ?? '')
      .filter((n) => n.startsWith('syncspace-local:'))
      .sort(),
  );

/** The pages this user's local store holds (read directly, without creating anything). */
export const localDocIds = (page: Page, userId: string) =>
  page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return [];
    return new Promise<string[]>((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const db = r.result;
        const g = db.transaction('docs').objectStore('docs').getAllKeys();
        g.onsuccess = () => {
          db.close();
          resolve(g.result.map(String));
        };
      };
    });
  }, `syncspace-local:${userId}`);
