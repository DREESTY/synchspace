import { randomBytes } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import type { Browser, Page } from '@playwright/test';
import { channelFor, MessageType, sealEnvelope } from '../../apps/collab/src/fanout/envelope';
import { DEV_FANOUT_SECRET, FanoutKey } from '../../apps/collab/src/fanout/keys';
import { Sender } from '../../apps/collab/src/fanout/replay';
import { TestClient } from '../../apps/collab/test/support/client';
import { addMember, browserSignIn, createWorkspace, ok } from '../support/api';
import {
  body,
  createDocument,
  grantAccess,
  pageReloadRefused,
  rawClients,
  room,
  status,
} from '../support/documents';
import { expect, test as base } from '../support/fixtures';
import { Cluster, type CollabInstance } from '../support/instances';

/**
 * Collaboration across several server instances (Phase 5 M7; plan §6), in real browsers against
 * the real stack: the web app, the backend, Postgres, Redis and two collaboration server processes
 * of the test's own with Redis fan-out on. Each browser is pinned to an instance; that they really
 * are on different processes is checked, not assumed (each instance's live connection count, the
 * fan-out's view of its peers, distinct process ids). Every wait polls a condition: no fixed sleeps.
 */

const test = base.extend<{ cluster: (count?: number) => Promise<Cluster> }>({
  // Playwright reads fixture dependencies from this pattern; this fixture has none.
  // eslint-disable-next-line no-empty-pattern
  cluster: async ({}, use) => {
    const made: Cluster[] = [];
    await use(async (count = 2) => {
      const c = await Cluster.create(count);
      made.push(c);
      return c;
    });
    for (const c of made) await c.stop();
  },
});
test.describe.configure({ timeout: 150_000 });

const raw = rawClients((fn) => test.afterEach(fn));
const LIMITS = { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 };
/** The page's paragraphs as the person reads them: other people's caret labels left out. */
const shown = (page: Page) =>
  body(page).evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.collaboration-carets__caret').forEach((c) => c.remove());
    return Array.from(copy.querySelectorAll('p'), (p) => p.textContent ?? '');
  });
const presence = (page: Page) => page.getByRole('group', { name: /Also here/ });

/** A person's browser (a context of its own) pinned to `instance`, signed in, at `url`. */
async function openOn(
  browser: Browser,
  cluster: Cluster,
  instance: CollabInstance,
  email: string,
  url: string,
): Promise<Page> {
  const page = await cluster.newPage(browser, instance);
  await browserSignIn(page, email, url);
  await expect(status(page)).toHaveAttribute('data-status', 'saved');
  expect(cluster.instanceOf(page)).toBe(instance);
  return page;
}

/** Publishes raw bytes on a Redis channel (straight to Redis): how many subscribers got them. */
async function redisPublish(channel: string, message: Buffer): Promise<number> {
  const url = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const bulk = (b: Buffer) =>
    Buffer.concat([Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')]);
  const command = Buffer.concat([
    Buffer.from('*3\r\n'),
    bulk(Buffer.from('PUBLISH')),
    bulk(Buffer.from(channel)),
    bulk(message),
  ]);
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(Number(url.port || 6379), url.hostname, () => socket.write(command));
    socket.once('data', (d) => {
      socket.end();
      const m = /^:(\d+)\r\n/.exec(d.toString());
      if (m) resolve(Number(m[1]));
      else reject(new Error(`unexpected reply ${d.toString()}`));
    });
    socket.once('error', reject);
  });
}

test('two people on different instances: presence, carets and simultaneous edits converge and are saved', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Across' });
  const url = `/w/${ws.slug}/d/${doc.id}`;

  const a = await openOn(browser, c, one, owner.email, url);
  const b = await openOn(browser, c, two, editor.email, url);
  // Really on different processes: each instance holds exactly its own page's connection.
  await expect.poll(async () => (await one.metrics()).connections).toBe(1);
  await expect.poll(async () => (await two.metrics()).connections).toBe(1);
  expect(one.pid).not.toBe(two.pid);

  // Presence and carets cross instances, both ways.
  await expect(a.getByRole('group', { name: 'Also here: Eddie Editor' })).toBeVisible();
  await expect(b.getByRole('group', { name: 'Also here: Olivia Owner' })).toBeVisible();
  await body(a).click();
  await a.keyboard.type('From Olivia.');
  await expect(body(b)).toContainText('From Olivia.');
  await expect(b.locator('.collaboration-carets__label')).toHaveText('Olivia Owner');
  await body(b).click();
  await b.keyboard.press('ControlOrMeta+End');
  await b.keyboard.press('Enter');
  await b.keyboard.type('From Eddie.');
  await expect(body(a)).toContainText('From Eddie.');
  await expect(a.locator('.collaboration-carets__label')).toHaveText('Eddie Editor');

  // Both type at the same time, each on its own instance: nothing lost or overwritten.
  await body(a).click();
  await a.keyboard.press('ControlOrMeta+Home');
  await a.keyboard.press('End');
  await Promise.all([
    a.keyboard.type(' Olivia again.', { delay: 15 }),
    b.keyboard.type(' Eddie again.', { delay: 15 }),
  ]);
  const expected = ['From Olivia. Olivia again.', 'From Eddie. Eddie again.'];
  for (const p of [a, b]) {
    await expect(body(p)).toContainText(expected[0]!);
    await expect(body(p)).toContainText(expected[1]!);
    await expect(status(p)).toHaveAttribute('data-status', 'saved');
  }
  // The same document on both servers and in the database (a fresh read from each instance).
  for (const instance of [one, two]) {
    const stored = await raw(owner.api, ws.id, doc.id, instance.url);
    await expect.poll(() => stored.paragraphs()).toEqual(expected);
  }
  expect((await two.metrics()).fanout.received).toBeGreaterThan(0);
});

test('an instance killed mid-session: its user moves to the other, loses nothing, and the content survives the restart', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Crash' });
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const a = await openOn(browser, c, one, owner.email, url);
  const b = await openOn(browser, c, two, editor.email, url);

  await body(b).click();
  await b.keyboard.type('Before the crash.');
  await expect(status(b)).toHaveAttribute('data-status', 'saved');
  await expect.poll(() => shown(a)).toEqual(['Before the crash.']);

  // The instance dies; until the "load balancer" hands the page a new server (held here, so
  // the test, not the jitter, decides when), what is typed waits in the page, not saved.
  const killedPid = two.pid;
  c.hold();
  await two.kill();
  await expect(status(b)).toHaveAttribute('data-status', 'reconnecting');
  await b.keyboard.type(' Typed while it was down.');
  await expect.poll(() => c.waiting).toBeGreaterThanOrEqual(1);
  await expect(status(b)).toHaveAttribute('data-status', 'reconnecting');
  c.release();
  // The page reconnects by itself, to the instance still alive, and its waiting edit is saved.
  await expect(status(b)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
  expect(c.instanceOf(b)).toBe(one);
  expect(c.socketsOf(b)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => shown(a)).toEqual(['Before the crash. Typed while it was down.']);
  await expect.poll(async () => (await one.metrics()).connections).toBe(2);

  // The instance comes back as a new process; a page opened on it loads everything.
  await two.start();
  expect(two.pid).not.toBe(killedPid);
  await c.expectPeers();
  const fresh = await openOn(browser, c, two, editor.email, url);
  await expect.poll(() => shown(fresh)).toEqual(['Before the crash. Typed while it was down.']);
  const stored = await raw(owner.api, ws.id, doc.id, two.url);
  expect(stored.paragraphs()).toEqual(['Before the crash. Typed while it was down.']);
  // Every edit exactly once: after a reload of the moved page too.
  await b.reload();
  await expect.poll(() => shown(b)).toEqual(['Before the crash. Typed while it was down.']);
});

test('a dropped connection that comes back on the other instance: same person once, edits kept, the old instance lets go', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Moving' });
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const a = await openOn(browser, c, one, owner.email, url);
  const b = await openOn(browser, c, two, editor.email, url);
  await body(b).click();
  await b.keyboard.type('Eddie on two.');
  await expect(a.locator('.collaboration-carets__label')).toHaveText('Eddie Editor');

  // Eddie's connection drops while instance two stays up; it comes back on instance one, where
  // Olivia is (his browser keeps its Yjs client id: the same person reclaims it there).
  c.hold();
  await c.move(b, one);
  await expect(status(b)).toHaveAttribute('data-status', 'reconnecting');
  await b.keyboard.type(' Typed while moving.');
  await expect.poll(() => c.waiting).toBeGreaterThanOrEqual(1);
  c.release();
  await expect(status(b)).toHaveAttribute('data-status', 'saved', { timeout: 30_000 });
  expect(c.instanceOf(b)).toBe(one);
  await expect.poll(async () => (await one.metrics()).connections).toBe(2);
  await expect.poll(async () => (await two.metrics()).connections).toBe(0);

  // One Eddie, one caret, everywhere; his edits once; his presence follows him.
  await expect(a.getByRole('group', { name: 'Also here: Eddie Editor' })).toBeVisible();
  await expect(a.locator('.collaboration-carets__label')).toHaveCount(1);
  await expect.poll(() => shown(a)).toEqual(['Eddie on two. Typed while moving.']);
  const watcher = await raw(owner.api, ws.id, doc.id, two.url);
  const eddies = (p: Map<number, Record<string, unknown> | null>) =>
    [...p.values()].filter((s) => (s?.user as { id?: string })?.id === editor.api.userId).length;
  await watcher.waitPresence((p) => eddies(p) === 1, 'Eddie once, seen from two', 20_000);
  await b.keyboard.type(' After.');
  await expect.poll(() => shown(a)).toEqual(['Eddie on two. Typed while moving. After.']);
  await expect
    .poll(() => watcher.paragraphs())
    .toEqual(['Eddie on two. Typed while moving. After.']);
  expect(eddies(watcher.presence)).toBe(1);
});

test('Redis down while both edit on different instances: each keeps saving, both converge when it returns', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Outage' });
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const a = await openOn(browser, c, one, owner.email, url);
  const b = await openOn(browser, c, two, editor.email, url);
  await body(a).click();
  await a.keyboard.type('Shared.');
  await expect.poll(() => shown(b)).toEqual(['Shared.']);

  c.redis.cut();
  for (const i of [one, two]) {
    await expect.poll(async () => (await i.health()).fanout?.state).toBe('bus-down');
  }
  await a.keyboard.type(' Olivia during.');
  await body(b).click();
  await b.keyboard.press('ControlOrMeta+End');
  await b.keyboard.press('Enter');
  await b.keyboard.type('Eddie during.');
  // Each instance stores its own user's edit (Postgres is up): acknowledged as saved.
  await expect(status(a)).toHaveAttribute('data-status', 'saved');
  await expect(status(b)).toHaveAttribute('data-status', 'saved');
  // Nothing crosses while Redis is down.
  await expect(body(a)).not.toContainText('Eddie during.');
  await expect(body(b)).not.toContainText('Olivia during.');

  c.redis.restore();
  for (const i of [one, two]) {
    await expect.poll(async () => (await i.health()).fanout?.state, { timeout: 20_000 }).toBe('ok');
  }
  const expected = ['Shared. Olivia during.', 'Eddie during.'];
  for (const p of [a, b]) {
    await expect(body(p)).toContainText(expected[0]!, { timeout: 15_000 });
    await expect(body(p)).toContainText(expected[1]!, { timeout: 15_000 });
  }
  for (const instance of [one, two]) {
    const stored = await raw(owner.api, ws.id, doc.id, instance.url);
    await expect.poll(() => stored.paragraphs()).toEqual(expected);
  }
  await a.reload();
  await expect(status(a)).toHaveAttribute('data-status', 'saved');
  await expect(body(a)).toContainText(expected[1]!);
});

test('permission changes and revocation reach a page open on another instance at once', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const member = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, member.api, 'EDITOR');
  // A private page shared with the member: the page's own grant is what decides (on a page the
  // whole workspace sees, a workspace editor keeps EDIT whatever the page grant says).
  const doc = await createDocument(owner.api, ws.id, { title: 'Rights', visibility: 'PRIVATE' });
  await grantAccess(owner.api, ws.id, doc.id, member.api.userId, 'EDIT');
  const url = `/w/${ws.slug}/d/${doc.id}`;
  const mine = await openOn(browser, c, one, owner.email, url);
  const theirs = await openOn(browser, c, two, member.email, url);
  await body(theirs).click();
  await theirs.keyboard.type('Member text.');
  await expect.poll(() => shown(mine)).toEqual(['Member text.']);

  // Narrowed to VIEW (the owner's change, through the backend and Redis): read-only at once,
  // and the server on that instance now refuses the member's writes.
  await grantAccess(owner.api, ws.id, doc.id, member.api.userId, 'VIEW');
  await expect(body(theirs)).toHaveAttribute('contenteditable', 'false', { timeout: 10_000 });
  const memberRaw = await raw(member.api, ws.id, doc.id, two.url);
  expect(memberRaw.scope).toBe('readonly');
  memberRaw.type('sneaky ');
  await expect.poll(() => memberRaw.syncStatus.includes(false)).toBe(true);
  await body(mine).click();
  await mine.keyboard.press('ControlOrMeta+End');
  await mine.keyboard.type(' Owner after.');
  await expect(status(mine)).toHaveAttribute('data-status', 'saved');
  await expect.poll(() => shown(theirs)).toEqual(['Member text. Owner after.']);
  const stored = await raw(owner.api, ws.id, doc.id, one.url);
  expect(stored.paragraphs()).toEqual(['Member text. Owner after.']);

  // Removed from the workspace: the page on the other instance closes; the owner carries on.
  // The page then reloads itself and is refused (404); the explanation must outlast that (in
  // CI it was replaced by "Page not available" within one round trip, the test then failing).
  const refused = pageReloadRefused(theirs, doc.id);
  await ok(
    await owner.api.request.delete(`/api/v1/workspaces/${ws.id}/members/${member.api.userId}`, {
      headers: { Authorization: `Bearer ${owner.api.token}` },
    }),
    204,
  );
  await refused;
  await expect(theirs.getByText("You don't have access to this page anymore")).toBeVisible({
    timeout: 10_000,
  });
  await expect(body(theirs)).toHaveCount(0);
  await expect(presence(mine)).toHaveCount(0);
  await mine.keyboard.type(' Still mine.');
  await expect(status(mine)).toHaveAttribute('data-status', 'saved');
  const again = await raw(member.api, ws.id, doc.id, two.url);
  expect(again.state).toBe('denied');
});

test('switching pages clears presence on the other instance', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const editor = await newPerson('Eddie Editor');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, editor.api, 'EDITOR');
  const first = await createDocument(owner.api, ws.id, { title: 'First' });
  const second = await createDocument(owner.api, ws.id, { title: 'Second' });
  const a = await openOn(browser, c, one, owner.email, `/w/${ws.slug}/d/${first.id}`);
  const b = await openOn(browser, c, two, editor.email, `/w/${ws.slug}/d/${first.id}`);
  await expect(a.getByRole('group', { name: 'Also here: Eddie Editor' })).toBeVisible();
  await body(b).click();
  await b.keyboard.type('Eddie was here.');
  await expect(a.locator('.collaboration-carets__label')).toHaveText('Eddie Editor');

  // Eddie moves to the second page (in the app): gone from the first everywhere, caret included.
  await b.getByRole('link', { name: 'Second' }).first().click();
  await expect(b).toHaveURL(new RegExp(`/d/${second.id}`));
  await expect(status(b)).toHaveAttribute('data-status', 'saved');
  await expect(presence(a)).toHaveCount(0);
  await expect(a.locator('.collaboration-carets__label')).toHaveCount(0);
  await expect.poll(async () => (await two.metrics()).documents).toBe(1); // the first unloaded

  // Olivia follows: they meet again on the second page, across instances.
  await a.getByRole('link', { name: 'Second' }).first().click();
  await expect(status(a)).toHaveAttribute('data-status', 'saved');
  await expect(a.getByRole('group', { name: 'Also here: Eddie Editor' })).toBeVisible();
  await expect(b.getByRole('group', { name: 'Also here: Olivia Owner' })).toBeVisible();
  expect(c.instanceOf(a)).toBe(one);
  expect(c.instanceOf(b)).toBe(two);
});

test('no access without rights, no one else’s name, and no forged fan-out message, on any instance', async ({
  browser,
  newPerson,
  cluster,
}) => {
  const c = await cluster(2);
  const [one, two] = c.instances as [CollabInstance, CollabInstance];
  const owner = await newPerson('Olivia Owner');
  const eve = await newPerson('Eve Intruder');
  const outsider = await newPerson('Oscar Outsider');
  const ws = await createWorkspace(owner.api);
  await addMember(owner.api, ws.id, eve.api, 'EDITOR');
  const doc = await createDocument(owner.api, ws.id, { title: 'Private', visibility: 'PRIVATE' });
  const page = await openOn(browser, c, one, owner.email, `/w/${ws.slug}/d/${doc.id}`);
  await body(page).click();
  await page.keyboard.type('Owner only.');
  await expect(status(page)).toHaveAttribute('data-status', 'saved');

  // No rights, on the other instance: a member without a grant, an outsider, a forged token.
  for (const who of [eve, outsider]) {
    const r = await raw(who.api, ws.id, doc.id, two.url);
    expect(r.state).toBe('denied');
    expect(r.deniedReason).toBe('not-found');
    expect(r.text()).toBe('');
  }
  const forged = await TestClient.open(
    two.url,
    room(ws.id, doc.id),
    `${owner.api.token.slice(0, -4)}AAAA`, // Olivia's token with its signature broken
  );
  expect(forged.state).toBe('denied');
  expect(forged.text()).toBe('');
  await forged.disconnect();

  // Eve, granted EDIT, claims to be Olivia in her presence, from the other instance: the
  // server stamps her own id, so Olivia's page shows Eve.
  await grantAccess(owner.api, ws.id, doc.id, eve.api.userId, 'EDIT');
  const eveRaw = await raw(eve.api, ws.id, doc.id, two.url);
  expect(eveRaw.state).toBe('authenticated');
  eveRaw.sendPresence([{ clock: 1, state: { user: { id: owner.api.userId, color: '#e11d48' } } }]);
  await expect(page.getByRole('group', { name: 'Also here: Eve Intruder' })).toBeVisible();
  await expect(page.getByRole('group', { name: /Also here: .*Olivia/ })).toHaveCount(0);

  // Eve tries to take over (and then remove) Olivia's own presence entry, whose Yjs client id
  // she learns from the relay; Olivia is on the other instance. Anyone watching still sees Olivia.
  const watcher = await raw(owner.api, ws.id, doc.id, two.url);
  const isOlivia = (s: Record<string, unknown> | null | undefined) =>
    (s?.user as { id?: string } | undefined)?.id === owner.api.userId;
  for (const r of [eveRaw, watcher]) {
    await r.waitPresence((p) => [...p.values()].some(isOlivia), 'Olivia present', 20_000);
  }
  const oliviaId = [...eveRaw.presence].find(([, s]) => isOlivia(s))![0];
  const dropped = (await two.metrics()).fanout.awarenessDropped as number;
  eveRaw.sendPresence([
    { clientId: oliviaId, clock: 1_000, state: { user: { id: eve.api.userId } } },
  ]);
  eveRaw.sendPresence([{ clientId: oliviaId, clock: 1_001, state: null }]);
  // A barrier: Eve's own next update reaches the watcher after the attempts were handled.
  eveRaw.sendPresence([{ clock: 2, state: { user: { color: '#2563eb' } } }]);
  await watcher.waitPresence(
    (p) => (p.get(eveRaw.doc.clientID)?.user as { color?: string })?.color === '#2563eb',
    'Eve’s later update',
  );
  expect(isOlivia(watcher.presence.get(oliviaId))).toBe(true);
  expect((await two.metrics()).fanout.awarenessDropped).toBeGreaterThan(dropped);
  await expect(page.getByRole('group', { name: 'Also here: Eve Intruder' })).toBeVisible();

  // A message published straight into Redis on the document's channel reaches both instances,
  // and both refuse it: signed with an unknown key, or with the right key but altered.
  const channel = channelFor(room(ws.id, doc.id));
  const before = await Promise.all(
    [one, two].map(async (i) => (await i.metrics()).fanout.rejected),
  );
  const seal = (key: FanoutKey) =>
    sealEnvelope(
      {
        type: MessageType.UPDATE,
        senderId: new Sender().id,
        seq: 1,
        sentAt: Date.now(),
        room: room(ws.id, doc.id),
        // Any bytes: the signature is checked before the payload is decoded.
        payload: Buffer.from('FORGED update bytes'),
      },
      key,
      channel,
      LIMITS,
    );
  expect(await redisPublish(channel, seal(FanoutKey.derive(randomBytes(32))))).toBe(2);
  const altered = Buffer.from(seal(FanoutKey.derive(Buffer.from(DEV_FANOUT_SECRET, 'base64'))));
  const at = altered.length - 40; // a payload byte: the MAC no longer matches
  altered.writeUInt8(altered.readUInt8(at) ^ 0xff, at);
  expect(await redisPublish(channel, altered)).toBe(2);
  for (const [k, i] of [one, two].entries()) {
    await expect
      .poll(async () => (await i.metrics()).fanout.rejected)
      .toMatchObject({
        'unknown-key': (before[k]!['unknown-key'] ?? 0) + 1,
        'bad-mac': (before[k]!['bad-mac'] ?? 0) + 1,
      });
  }
  await expect.poll(() => shown(page)).toEqual(['Owner only.']);
  const stored = await raw(owner.api, ws.id, doc.id, two.url);
  expect(stored.paragraphs()).toEqual(['Owner only.']);
});
