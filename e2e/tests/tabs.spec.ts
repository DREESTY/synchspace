import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import { type Api, browserSignIn, createWorkspace, ok } from '../support/api';
import { body, createDocument, docs, rawClients, status } from '../support/documents';
import { expect, test } from '../support/fixtures';
import { collabLink, localDbs, localDocIds } from '../support/offline';

/**
 * Phase 6 M5: one person with the same page open in several tabs of one browser. Real tabs, real
 * IndexedDB, BroadcastChannel and Web Locks, against the real servers.
 */

const raw = rawClients((fn) => test.afterEach(fn));

async function network(ctx: BrowserContext) {
  const link = await collabLink(ctx);
  return {
    async off() {
      await link.cut();
      await ctx.setOffline(true);
    },
    async on() {
      link.restore();
      await ctx.setOffline(false);
    },
  };
}
/** One tab's own connection to the collaboration server. */
async function ownLink(page: Page) {
  let mode: 'up' | 'cut' | 'mute' = 'up';
  const live = new Set<WebSocketRoute>();
  await page.routeWebSocket(/ws:\/\/localhost:1234/, (ws) => {
    if (mode === 'cut') return void ws.close();
    live.add(ws);
    const server = ws.connectToServer();
    // Muted: the socket looks alive, and nothing typed gets out (a tab dying while it sends).
    ws.onMessage((m) => {
      if (mode !== 'mute') server.send(m);
    });
  });
  return {
    async cut() {
      mode = 'cut';
      for (const r of live) await r.close();
      live.clear();
    },
    mute: () => void (mode = 'mute'),
    restore: () => void (mode = 'up'),
  };
}
/** Every message these tabs send on their connections, from now on. */
function outgoing(...pages: Page[]) {
  const frames: string[] = [];
  for (const p of pages)
    p.on('websocket', (ws) =>
      ws.on('framesent', ({ payload }) => {
        frames.push(typeof payload === 'string' ? payload : payload.toString('latin1'));
      }),
    );
  return (text: string) => frames.filter((f) => f.includes(text));
}
/** The page's text, without the name labels on the other tabs' cursors. */
const reads = (page: Page, text: string, timeout = 15_000) =>
  expect
    .poll(
      () =>
        body(page).evaluate((el) => {
          const copy = el.cloneNode(true) as HTMLElement;
          copy.querySelectorAll('.collaboration-carets__caret').forEach((c) => c.remove());
          return (copy.textContent ?? '').replace(/[\u2060\u200b]/g, '');
        }),
      { timeout },
    )
    .toBe(text);
const saved = (page: Page) =>
  expect(status(page)).toHaveAttribute('data-status', 'saved', { timeout: 40_000 });
const stored = (page: Page) => expect(status(page)).toHaveAttribute('data-local', 'stored');
async function type(page: Page, text: string, at: 'Control+Home' | 'Control+End' = 'Control+End') {
  await page.bringToFront();
  await body(page).click();
  // The click may still be placing the cursor when the key is pressed.
  await expect(async () => {
    await page.keyboard.press(at);
    await page.waitForTimeout(50);
    const [before, after] = await body(page).evaluate((el) => {
      const { focusNode, focusOffset } = getSelection()!;
      const text = (from: [Node, number], to: [Node, number]) => {
        const r = document.createRange();
        r.setStart(...from);
        r.setEnd(...to);
        const part = r.cloneContents();
        part.querySelectorAll('.collaboration-carets__caret').forEach((c) => c.remove());
        return (part.textContent ?? '').length;
      };
      const here: [Node, number] = [focusNode!, focusOffset];
      return [text([el, 0], here), text(here, [el, el.childNodes.length])];
    });
    expect(at === 'Control+Home' ? before : after).toBe(0);
  }).toPass({ timeout: 10_000 });
  await page.keyboard.type(text);
}
async function start(owner: { api: Api; email: string }, first: Page, tabs = 2) {
  const ws = await createWorkspace(owner.api);
  const doc = await createDocument(owner.api, ws.id, { title: 'Shared page' });
  const url = `/w/${ws.slug}/d/${doc.id}`;
  await browserSignIn(first, owner.email, url);
  await saved(first);
  const pages = [first];
  while (pages.length < tabs) pages.push(await first.context().newPage());
  return { ws, doc, url, pages };
}

test('three tabs offline: each shows what the others type in the same paragraph; back online everything is saved once', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const net = await network(page.context());
  const { ws, doc, url, pages } = await start(owner, page, 3);
  const [a, b, c] = pages as [Page, Page, Page];
  for (const p of [b, c]) {
    await p.goto(url);
    await saved(p);
  }
  await type(a, 'Middle.');
  for (const p of pages) {
    await saved(p);
    await reads(p, 'Middle.');
  }
  await net.off();
  await type(a, ' From A.');
  await reads(b, 'Middle. From A.');
  await type(b, 'From B. ', 'Control+Home');
  await type(c, ' From C.');
  for (const p of pages) {
    await reads(p, 'From B. Middle. From A. From C.');
    await expect(status(p)).toHaveAttribute('data-status', 'offline');
    await stored(p);
  }
  await net.on();
  for (const p of pages) await saved(p);
  const o = await raw(owner.api, ws.id, doc.id);
  expect(o.paragraphs()).toEqual(['From B. Middle. From A. From C.']);
});

test('one tab without a connection: another one sends its edits and passes on what others write', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const { ws, doc, url, pages } = await start(owner, page);
  const [online, cutOff] = pages as [Page, Page];
  const link = await ownLink(cutOff);
  await cutOff.goto(url);
  await saved(cutOff);
  await link.cut();
  await expect(status(cutOff)).toHaveAttribute('data-status', 'reconnecting');
  await type(cutOff, 'Without a connection.');
  await reads(online, 'Without a connection.');
  await saved(online);
  const o = await raw(owner.api, ws.id, doc.id);
  await expect.poll(() => o.paragraphs()).toEqual(['Without a connection.']); // saved already
  await type(online, ' And with one.');
  await reads(cutOff, 'Without a connection. And with one.', 15_000);
  await expect(status(cutOff)).toHaveAttribute('data-status', 'reconnecting');
  link.restore();
  await saved(cutOff);
  expect(o.paragraphs()).toEqual(['Without a connection. And with one.']);
});

test('a tab crashes before its edit got out: the tab next to it saves it', async ({
  page,
  newPerson,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'crashing a tab needs the Chromium protocol');
  const owner = await newPerson('Olivia Owner');
  const { ws, doc, url, pages } = await start(owner, page);
  const [survivor, victim] = pages as [Page, Page];
  const link = await ownLink(victim);
  await victim.goto(url);
  await saved(victim);
  link.mute();
  await type(victim, 'Written just before the crash.');
  await stored(victim);
  const crashed = victim.waitForEvent('crash');
  const cdp = await victim.context().newCDPSession(victim);
  void cdp.send('Page.crash').catch(() => {}); // never answers
  await crashed;
  await reads(survivor, 'Written just before the crash.', 20_000);
  await saved(survivor);
  const o = await raw(owner.api, ws.id, doc.id);
  await expect.poll(() => o.paragraphs()).toEqual(['Written just before the crash.']);
});

test('different pages in different tabs, offline: both kept; closing one tab loses nothing', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const net = await network(page.context());
  const { ws, doc, pages } = await start(owner, page);
  const [first, second] = pages as [Page, Page];
  const doc2 = await createDocument(owner.api, ws.id, { title: 'Another page' });
  await second.goto(`/w/${ws.slug}/d/${doc2.id}`);
  await saved(second);
  await net.off();
  await type(first, 'In the first.');
  await type(second, 'In the second.');
  await stored(first);
  await stored(second);
  await second.close();
  await net.on();
  await saved(first);
  await reads(first, 'In the first.');
  const reopened = await page.context().newPage();
  await reopened.goto(`/w/${ws.slug}/d/${doc2.id}`);
  await saved(reopened);
  await reads(reopened, 'In the second.');
  expect((await raw(owner.api, ws.id, doc.id)).paragraphs()).toEqual(['In the first.']);
});

test('one tab’s offline paste is too large: it alone is set aside, the other tab’s edit is saved', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const net = await network(page.context());
  const { ws, doc, url, pages } = await start(owner, page);
  const [fine, large] = pages as [Page, Page];
  await large.goto(url);
  await saved(large);
  await net.off();
  await type(fine, 'Small and fine.');
  await stored(fine);
  await reads(large, 'Small and fine.');
  await large.bringToFront();
  await body(large).click();
  await large.keyboard.press('Control+End');
  await large.keyboard.press('Enter');
  await large.keyboard.insertText('x'.repeat(1_100_000));
  await stored(large);
  await expect
    .poll(async () => (await body(fine).textContent())?.length, { timeout: 20_000 })
    .toBeGreaterThan(1_100_000);
  const sent = outgoing(fine, large);
  await net.on();
  await expect(large.getByRole('region', { name: "Edits that couldn't be saved" })).toContainText(
    'over its size limit',
    { timeout: 40_000 },
  );
  const o = await raw(owner.api, ws.id, doc.id);
  await expect.poll(() => o.paragraphs()[0], { timeout: 40_000 }).toBe('Small and fine.');
  await fine.reload();
  await saved(fine);
  await reads(fine, 'Small and fine.');
  expect(o.paragraphs().join('').length).toBeLessThan(100);
  await expect(fine.locator('[data-set-aside]')).toHaveCount(1);
  // Judged apart: the large one was sent once, by one tab, and never with the small one.
  await fine.waitForTimeout(3_000);
  expect(sent('x'.repeat(1_000))).toHaveLength(1);
  expect(sent('Small and fine.').filter((f) => f.includes('xxx'))).toEqual([]);
});

test('one tab’s edit breaks the content rules: sent once, set aside; another tab’s edit is saved', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const net = await network(page.context());
  const { ws, doc, url, pages } = await start(owner, page);
  const [bad, fine] = pages as [Page, Page];
  await type(bad, 'Saved before.');
  await saved(bad);
  await fine.goto(url);
  await saved(fine);
  await net.off();
  await type(fine, 'Fine. ', 'Control+Home');
  await stored(fine);
  await reads(bad, 'Fine. Saved before.');
  // What no editor writes, as a broken extension or a script might: straight into the store that
  // both tabs read, as an edit of a tab that is gone.
  await bad.evaluate(
    async ({ userId, docId }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(`syncspace-local:${userId}`);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      // One insertion by client 7: text in a root the editor doesn't use, and the server refuses.
      const text = (t: string) => [t.length, ...[...t].map((c) => c.charCodeAt(0))];
      const update = Uint8Array.from([
        1,
        1,
        7,
        0,
        4,
        1,
        ...text('elsewhere'),
        ...text('hidden'),
        0,
      ]);
      const tx = db.transaction(['updates', 'docs'], 'readwrite');
      tx.objectStore('updates').add({ docId, update, local: true, at: Date.now(), by: 'gone' });
      const rec = tx.objectStore('docs').get(docId);
      rec.onsuccess = () => tx.objectStore('docs').put({ ...rec.result, unsynced: true });
      await new Promise((resolve) => (tx.oncomplete = resolve));
      db.close();
      const c = new BroadcastChannel(`syncspace-page:${userId}:${docId}`);
      c.postMessage('changed');
      c.close();
    },
    { userId: owner.api.userId, docId: doc.id },
  );
  await bad.waitForTimeout(1_000);
  const sent = outgoing(bad, fine);
  await net.on();
  const o = await raw(owner.api, ws.id, doc.id);
  await expect.poll(() => o.paragraphs(), { timeout: 40_000 }).toEqual(['Fine. Saved before.']);
  for (const p of [bad, fine]) await saved(p);
  await expect.poll(() => sent('elsewhere').length).toBe(1);
  await bad.waitForTimeout(3_000);
  expect(sent('elsewhere')).toHaveLength(1);
  expect(sent('elsewhere').filter((f) => f.includes('Fine.'))).toEqual([]);
  expect(o.paragraphs()).toEqual(['Fine. Saved before.']);
});

test('a page deleted for good: its copy stays while a cut-off tab shows it, and goes once that is closed', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const { ws, doc, url, pages } = await start(owner, page);
  const [cleaner, user] = pages as [Page, Page];
  const link = await ownLink(user);
  await user.goto(url);
  await type(user, 'Saved text.');
  await saved(user);
  await cleaner.goto('/app');
  await link.cut();
  const at = `${docs(ws.id)}/${doc.id}`;
  await ok(await owner.api.post(`${at}/trash`), 204);
  await ok(await owner.api.delete(at), 204);
  const answered = cleaner.waitForResponse((r) => r.url().endsWith(at) && r.status() === 404);
  await cleaner.reload();
  await answered;
  await cleaner.waitForTimeout(1_000);
  expect(await localDocIds(cleaner, owner.api.userId)).toContain(doc.id);
  await user.close();
  // The browser lets go of a closed tab up to a second or so later; until then it counts as open.
  await expect
    .poll(() =>
      cleaner.evaluate(async (id) => {
        const { held } = await navigator.locks.query();
        return (held ?? []).some((l) => l.name?.endsWith(id));
      }, doc.id),
    )
    .toBe(false);
  await cleaner.reload();
  await expect.poll(() => localDocIds(cleaner, owner.api.userId)).not.toContain(doc.id);
});

test('signing out in one tab ends the others and deletes this device’s copy', async ({
  page,
  newPerson,
}) => {
  const owner = await newPerson('Olivia Owner');
  const { url, pages } = await start(owner, page, 3);
  const [a, b, c] = pages as [Page, Page, Page];
  for (const p of [b, c]) {
    await p.goto(url);
    await saved(p);
  }
  await type(a, 'Before leaving.');
  for (const p of pages) await saved(p);
  await a.getByRole('button', { name: /Account menu/ }).click();
  await a.getByRole('menuitem', { name: 'Sign out' }).click();
  for (const p of pages) {
    await p.waitForURL(/\/login/);
    await expect(p.getByText('Before leaving.')).toHaveCount(0);
  }
  await expect.poll(() => localDbs(a)).toEqual([]);
});
