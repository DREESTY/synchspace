/**
 * Phase 6 M0 spike, real-browser half: the local store's IndexedDB layer
 * (apps/web/src/lib/local/idb.ts, compiled as is) in a real Chromium-based browser, for what a
 * spec implementation cannot show: a browser crash in the middle of writes, a real quota, site
 * data cleared by the browser, two tabs, timings. No SyncSpace server is involved: the page is
 * served by Playwright routing on http://spike.localhost (a secure context, like localhost).
 *
 *   cd e2e && PW_CHANNEL=msedge npx playwright test -c playwright.spike.config.ts
 *
 * Results are printed as `[spike]` lines and recorded in docs/PHASE_6_PLAN_DRAFT.md (M0).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import ts from 'typescript';

const ORIGIN = 'http://spike.localhost';
const idbSource = readFileSync(
  fileURLToPath(new URL('../../apps/web/src/lib/local/idb.ts', import.meta.url)),
  'utf8',
);
const idbJs = ts.transpileModule(idbSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

// The spike's store: `updates` rows {ids, payload} and one `marks` key per write, written in the
// same transaction, so a torn write would show as ids without marks (or the reverse).
const spikeJs = `
import * as idb from '/idb.js';
const upgrade = (db) => {
  if (!db.objectStoreNames.contains('updates')) db.createObjectStore('updates', { autoIncrement: true });
  if (!db.objectStoreNames.contains('marks')) db.createObjectStore('marks');
};
const result = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, kind: e.kind, name: e.cause && e.cause.name }));
window.spike = {
  idb, events: [],
  async open(name = 'spike') {
    spike.db = await idb.openDatabase(indexedDB, name, 1, {
      upgrade,
      onVersionChange: () => spike.events.push('versionchange'),
      onUnexpectedClose: () => spike.events.push('unexpected-close'),
    });
    return true;
  },
  write(n, size, durability) {
    // Random bytes: Chromium compresses stored values, so zeros would hardly use any space.
    const payload = new Uint8Array(size);
    for (let o = 0; o < size; o += 65536) crypto.getRandomValues(payload.subarray(o, Math.min(size, o + 65536)));
    return result(idb.runTransaction(spike.db, ['updates', 'marks'], 'readwrite', (tx) => {
      tx.objectStore('updates').add({ ids: [n], payload });
      tx.objectStore('marks').put(true, n);
      return () => n;
    }, { durability }));
  },
  state() {
    return idb.runTransaction(spike.db, ['updates', 'marks'], 'readonly', (tx) => {
      const u = tx.objectStore('updates').getAll();
      const m = tx.objectStore('marks').getAllKeys();
      return () => ({ ids: u.result.flatMap((r) => r.ids).sort((a, b) => a - b), rows: u.result.length, marks: m.result.slice().sort((a, b) => a - b) });
    });
  },
  compact() {
    return result(idb.runTransaction(spike.db, 'updates', 'readwrite', (tx) => {
      const s = tx.objectStore('updates');
      const keys = s.getAllKeys();
      const vals = s.getAll();
      let n = 0;
      vals.onsuccess = () => {
        if (vals.result.length < 2) return;
        s.add({ ids: vals.result.flatMap((r) => r.ids), payload: new Uint8Array(16) });
        for (const k of keys.result) s.delete(k);
        n = keys.result.length;
      };
      return () => n;
    }, { durability: 'strict' }));
  },
  deleteDb(name = 'spike') {
    spike.db && spike.db.close();
    let blocked = false;
    return idb.deleteDatabase(indexedDB, name, () => { blocked = true; }).then(() => ({ blocked }));
  },
  async databases() { return idb.listDatabases(indexedDB); },
};
window.ready = true;
`;

const html = `<!doctype html><meta charset="utf-8"><title>idb spike</title><script type="module" src="/spike.js"></script>`;

declare global {
  interface Window {
    ready?: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    spike: any;
  }
}

async function serve(ctx: BrowserContext) {
  await ctx.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/idb.js') return route.fulfill({ contentType: 'text/javascript', body: idbJs });
    if (path === '/spike.js')
      return route.fulfill({ contentType: 'text/javascript', body: spikeJs });
    return route.fulfill({ contentType: 'text/html', body: html });
  });
}

async function openPage(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => window.ready === true);
  await page.evaluate(() => window.spike.open());
  return page;
}

const channel = process.env.PW_CHANNEL;
async function launch(dir: string) {
  const ctx = await chromium.launchPersistentContext(dir, {
    ...(channel ? { channel } : {}),
    headless: true,
  });
  await serve(ctx);
  return ctx;
}

function log(name: string, data: unknown) {
  console.log(`[spike] ${name}: ${JSON.stringify(data)}`);
}

const dirs: string[] = [];
function profile() {
  const d = mkdtempSync(join(tmpdir(), 'ss-idb-spike-'));
  dirs.push(d);
  return d;
}
test.afterAll(() => {
  // A crashed browser's helper processes can hold files for a while; leftovers are only temp.
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      console.log(`[spike] could not remove ${d} yet`);
    }
  }
});

/** Crashes the whole browser process (not a clean shutdown) and waits until it is gone. */
async function crashBrowser(ctx: BrowserContext, page: Page) {
  const closed = new Promise<void>((r) => ctx.once('close', () => r()));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Browser.crash' as never).catch(() => {});
  await closed;
}

for (const durability of ['relaxed', 'strict'] as const) {
  test(`browser crash during writes (${durability}): every confirmed write survives, no write is torn`, async () => {
    const dir = profile();
    let ctx = await launch(dir);
    let page = await openPage(ctx);
    const confirmed: number[] = await page.evaluate(async (d) => {
      const ok: number[] = [];
      for (let i = 0; i < 100; i++) {
        const r = await window.spike.write(i, 1024, d);
        if (r.ok) ok.push(i);
      }
      return ok;
    }, durability);
    expect(confirmed).toHaveLength(100);
    // 400 more writes in flight, confirmed ones counted in the page, then crash at once.
    await page.evaluate((d) => {
      window.spike.late = [];
      for (let i = 100; i < 500; i++)
        window.spike.write(i, 8192, d).then((r: { ok: boolean }) => {
          if (r.ok) window.spike.late.push(i);
        });
    }, durability);
    await page.waitForFunction(() => window.spike.late.length >= 20);
    const lateSeen: number[] = await page.evaluate(() => window.spike.late.slice());
    await crashBrowser(ctx, page);

    ctx = await launch(dir);
    page = await openPage(ctx);
    const state = await page.evaluate(() => window.spike.state());
    await ctx.close();
    for (const n of confirmed) expect(state.ids).toContain(n);
    for (const n of lateSeen) expect(state.ids).toContain(n); // confirmed before the crash
    expect(state.ids).toEqual(state.marks); // atomic: both parts of every write, or neither
    log(`crash-${durability}`, {
      confirmedBeforeCrash: confirmed.length + lateSeen.length,
      inFlight: 400,
      survived: state.ids.length,
    });
  });
}

for (const delayMs of [0, 40, 150, -1]) {
  // -1: crash right after the compaction is confirmed (its result must then be what survives).
  test(`browser crash ${delayMs} ms into a compaction: the rows read are replaced as one step, nothing lost`, async () => {
    const dir = profile();
    let ctx = await launch(dir);
    let page = await openPage(ctx);
    await test.step('write 300 rows (19 MB)', () =>
      page.evaluate(async () => {
        for (let i = 0; i < 300; i++) await window.spike.write(i, 64 * 1024, 'relaxed');
      }));
    await test.step('start compaction and more writes, then crash', async () => {
      await page.evaluate(() => {
        window.spike.compacted = null;
        window.spike.compact().then((r: unknown) => (window.spike.compacted = r));
        for (let i = 300; i < 400; i++) window.spike.write(i, 2048, 'relaxed');
      });
      if (delayMs >= 0) await page.waitForTimeout(delayMs);
      else
        await page.waitForFunction(() => window.spike.compacted !== null, null, {
          timeout: 60_000,
        });
      const seen = await page.evaluate(() => window.spike.compacted);
      log(`crash-compaction-${delayMs}ms-before-crash`, { compactionConfirmed: seen });
      await crashBrowser(ctx, page);
    });
    const s = await test.step('relaunch and read', async () => {
      ctx = await launch(dir);
      page = await openPage(ctx);
      return page.evaluate(() => window.spike.state());
    });
    await ctx.close();
    for (let i = 0; i < 300; i++) expect(s.ids).toContain(i);
    expect(new Set(s.ids).size).toBe(s.ids.length); // never both the old rows and the merged one
    expect(s.ids).toEqual(s.marks.filter((m: number) => s.ids.includes(m)));
    if (delayMs < 0) expect(s.rows).toBeLessThanOrEqual(101); // confirmed → it is what survived
    log(`crash-compaction-${delayMs}ms`, {
      outcome: s.rows <= 101 ? 'compaction committed' : 'compaction not committed',
      rows: s.rows,
      ids: s.ids.length,
    });
  });
}

test('tab (renderer) crash: confirmed writes are kept', async () => {
  const dir = profile();
  const ctx = await launch(dir);
  const page = await openPage(ctx);
  await page.evaluate(async () => {
    for (let i = 0; i < 50; i++) await window.spike.write(i, 512, 'relaxed');
  });
  const crashed = new Promise<void>((r) => page.once('crash', () => r()));
  const cdp = await ctx.newCDPSession(page);
  void cdp.send('Page.crash').catch(() => {});
  await crashed;
  const again = await openPage(ctx);
  const s = await again.evaluate(() => window.spike.state());
  await ctx.close();
  expect(s.ids).toHaveLength(50);
});

test('quota exhaustion is reported as quota, earlier data intact, writable again after cleanup', async () => {
  const ctx = await launch(profile());
  const page = await openPage(ctx);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send(
    'Storage.overrideQuotaForOrigin' as never,
    {
      origin: ORIGIN,
      quotaSize: 3 * 1024 * 1024,
    } as never,
  );
  const out = await page.evaluate(async () => {
    let i = 0;
    for (; i < 400; i++) {
      const r = await window.spike.write(i, 64 * 1024, 'relaxed');
      if (!r.ok) return { failedAt: i, error: r, state: await window.spike.state() };
    }
    return { failedAt: -1 };
  });
  log('quota', { failedAt: out.failedAt, error: out.error });
  expect(out.failedAt).toBeGreaterThan(0);
  expect(out.error).toMatchObject({ ok: false, kind: 'quota', name: 'QuotaExceededError' });
  expect(out.state.ids).toHaveLength(out.failedAt); // everything confirmed is there…
  expect(out.state.ids).toEqual(out.state.marks); // …and the failed write left nothing half-done
  // Freeing space (compaction or deleting a page's copy) makes writes work again.
  const after = await page.evaluate(async () => {
    await window.spike.compact();
    return window.spike.write(9999, 1024, 'relaxed');
  });
  expect(after.ok).toBe(true);
  await ctx.close();
});

test('two tabs appending while both compact: the union of all writes is kept', async () => {
  const ctx = await launch(profile());
  const a = await openPage(ctx);
  const b = await openPage(ctx);
  const run = (p: Page, from: number) =>
    p.evaluate(async (start) => {
      const all = [];
      for (let i = start; i < start + 300; i++) {
        all.push(window.spike.write(i, 256, 'relaxed'));
        if (i % 25 === 0) all.push(window.spike.compact());
      }
      return (await Promise.all(all)).every((r: { ok: boolean }) => r.ok);
    }, from);
  const [okA, okB] = await Promise.all([run(a, 0), run(b, 10_000)]);
  expect(okA && okB).toBe(true);
  const s = await a.evaluate(() => window.spike.state());
  await ctx.close();
  expect(s.ids).toHaveLength(600);
  expect(new Set(s.ids).size).toBe(600);
  log('two-tabs', { rowsAfter: s.rows });
});

test('deleting the database (sign-out) closes other tabs first; their late writes fail and recreate nothing', async () => {
  const ctx = await launch(profile());
  const a = await openPage(ctx);
  const b = await openPage(ctx);
  await a.evaluate(() => window.spike.write(1, 16, 'relaxed'));
  const del = await a.evaluate(() => window.spike.deleteDb());
  expect(del.blocked).toBe(false);
  expect(await b.evaluate(() => window.spike.events)).toContain('versionchange');
  const late = await b.evaluate(() => window.spike.write(2, 16, 'relaxed'));
  expect(late).toMatchObject({ ok: false, kind: 'closed' });
  expect(await a.evaluate(() => window.spike.databases())).toEqual([]);
  await ctx.close();
});

test('site data cleared by the browser while open: reported, later writes fail as closed', async () => {
  const ctx = await launch(profile());
  const page = await openPage(ctx);
  await page.evaluate(() => window.spike.write(1, 16, 'relaxed'));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send(
    'Storage.clearDataForOrigin' as never,
    {
      origin: ORIGIN,
      storageTypes: 'indexeddb',
    } as never,
  );
  await page.waitForFunction(() => window.spike.events.length > 0);
  const events = await page.evaluate(() => window.spike.events);
  const late = await page.evaluate(() => window.spike.write(2, 16, 'relaxed'));
  const dbs = await page.evaluate(() => window.spike.databases());
  log('cleared', { events, late, dbs });
  expect(events.length).toBeGreaterThan(0);
  expect(late).toMatchObject({ ok: false, kind: 'closed' });
  expect(dbs).toEqual([]);
  await ctx.close();
});

test('timings: write latency by durability, load time by stored size', async () => {
  const ctx = await launch(profile());
  const page = await openPage(ctx);
  const t = await page.evaluate(async () => {
    const lat = async (d: string) => {
      const t0 = performance.now();
      for (let i = 0; i < 200; i++) await window.spike.write(i, 300, d);
      return (performance.now() - t0) / 200;
    };
    await lat('relaxed'); // warm-up, not counted
    const runs = { relaxed: [] as number[], strict: [] as number[] };
    for (let r = 0; r < 3; r++) {
      runs.strict.push(await lat('strict'));
      runs.relaxed.push(await lat('relaxed'));
    }
    const median = (xs: number[]) => xs.slice().sort((a, b) => a - b)[1]!;
    const relaxed = median(runs.relaxed);
    const strict = median(runs.strict);
    const loads: Record<string, number> = {};
    for (const mb of [1, 5, 20]) {
      await window.spike.deleteDb();
      await window.spike.open();
      const rows = 1000;
      const size = Math.floor((mb * 1024 * 1024) / rows);
      const all = [];
      for (let i = 0; i < rows; i++) all.push(window.spike.write(i, size, 'relaxed'));
      await Promise.all(all);
      const t0 = performance.now();
      await window.spike.state();
      loads[`${mb}MB`] = Math.round(performance.now() - t0);
    }
    return { msPerWrite: { relaxed: +relaxed.toFixed(2), strict: +strict.toFixed(2) }, loads };
  });
  log('timings', t);
  await ctx.close();
});
