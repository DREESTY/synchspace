/**
 * What reaches the server from several tabs, and what never does again once refused (Phase 6 M5):
 * real CollabSessions with one user's store, against a server that speaks the real protocol and
 * keeps every payload (`FakeCollab`). After every test, whatever happened in it:
 * - no payload held anything of an earlier refused one, from whichever tab;
 * - no submission held edits made in two tabs.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { FakeCollab } from '../../test/collab-server';
import { installLocks } from '../../test/locks';
import { heldEdits } from '../local/held-edits';
import { LocalStoreError } from '../local/idb';
import { plainText } from '../local/refused';
import { tabSetAside } from '../local/tab-set-aside';
import { LocalUserStore } from '../local/user-store';

vi.mock('../auth/token-store', () => ({
  getAccessToken: () => ({ token: 'access-1', expiresAt: Date.now() + 15 * 60_000 }),
  isExpiring: () => false,
  onAccessTokenChange: () => () => {},
}));
vi.mock('../auth/session', () => ({ refreshSession: vi.fn(), subscribe: () => () => {} }));

import { CollabSession } from './session';

let factory: IDBFactory;
let server: FakeCollab;
let tabs: Tab[] = [];
let stores: LocalUserStore[] = [];
/** Which tab each Yjs client id is the typing of. */
let typedIn: Map<string, string>;
let removeLocks: () => void;

type Tab = { name: string; session: CollabSession; store: LocalUserStore };

beforeEach(() => {
  factory = new IDBFactory();
  server = new FakeCollab();
  typedIn = new Map();
  removeLocks = installLocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  tabs.forEach((t) => t.session.destroy());
  await settle(20);
  stores.forEach((s) => s.close());
  tabs = [];
  stores = [];
  tabSetAside.discard('u1');
  heldEdits.discard('u1');
  removeLocks();
  vi.restoreAllMocks();
  expect(server.resent()).toEqual([]);
  for (const p of server.payloads.filter((q) => q.kind === 'submission'))
    expect(new Set(Object.keys(p.edits.inserts).map((c) => typedIn.get(c))).size).toBeLessThan(2);
});

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));
async function openTab(name: string, o: { offline?: boolean } = {}): Promise<Tab> {
  if (o.offline) server.cut(name);
  const store = (await LocalUserStore.open({ factory, userId: 'u1', create: () => true }))!;
  stores.push(store);
  const session = new CollabSession({
    workspaceId: 'w1',
    documentId: 'd1',
    userId: 'u1',
    title: 'Plans',
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: server.socketFor(name),
    random: () => 0,
    localStore: Promise.resolve(store),
  });
  typedIn.set(String(session.doc.clientID), name);
  const tab = { name, session, store };
  tabs.push(tab);
  if (o.offline) {
    // As a page that was loaded, with edit access, before its connection went.
    Object.assign(session as unknown as object, { loaded: true, readOnly: false });
    await settle(30);
  } else await online(tab);
  return tab;
}
/** Connected (or already over: what it found stored was refused through another tab meanwhile). */
const online = (t: Tab) =>
  vi.waitFor(
    () => {
      const { connected } = t.session as unknown as { connected: boolean };
      const { superseded, refused } = t.session.getSnapshot();
      expect(connected || superseded || refused !== undefined).toBe(true);
    },
    { timeout: 8_000, interval: 10 },
  );
/** The network is back; the page doesn't wait for its backoff. */
async function reconnect(...list: Tab[]) {
  server.restore();
  for (const t of list) {
    server.restore(t.name);
    const { socket } = t.session as unknown as {
      socket: { status: string; setConfiguration(c: object): void; connect(): Promise<unknown> };
    };
    socket.setConfiguration({ initialDelay: 0, minDelay: 5, delay: 5 });
    if (socket.status === 'disconnected') void socket.connect();
  }
}
const fragment = (t: Tab) => t.session.doc.getXmlFragment(DOCUMENT_FRAGMENT);
function type(t: Tab, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText(text)]);
  fragment(t).push([p]);
}
const textAt = (t: Tab, i = 0) => (fragment(t).get(i) as Y.XmlElement).get(0) as Y.XmlText;
const shown = (t: Tab) => fragment(t).toString();
const saved = () => server.doc.getXmlFragment(DOCUMENT_FRAGMENT).toString();
const until = (check: () => void | Promise<void>, timeout = 8_000) =>
  vi.waitFor(check, { timeout, interval: 10 });
const shows = (t: Tab, text: string) => until(() => expect(shown(t)).toContain(text));
const isSaved = (text: string) => until(() => expect(saved()).toContain(text));
const stored = (t: Tab) => until(() => expect(t.session.getSnapshot().local).toBe('stored'));
const clean = (...list: Tab[]) =>
  until(() => list.forEach((t) => expect(t.session.getSnapshot().pending).toBe(0)));
const aside = async (t: Tab) =>
  (await t.store.listSetAside()).map((e) => plainText(e.content)).sort();
const superseded = (t: Tab) => until(() => expect(t.session.getSnapshot().superseded).toBe(true));
const keptOnDevice = (t: Tab) =>
  until(() => expect(t.session.getSnapshot().refused?.kept).toBe('device'));
const refuseText = (text: string, reason: 'too-large' | 'invalid-content' = 'invalid-content') => {
  server.refuse = (p) => (p.text.includes(text) ? reason : null);
};
const tooLarge = (limit: number) => {
  server.refuse = (p) => (p.update.byteLength > limit ? 'too-large' : null);
};

describe('edits of several tabs, sent by one', () => {
  it('go out as one submission for each tab, the next only once the one before is confirmed', async () => {
    const a = await openTab('a');
    const b = await openTab('b', { offline: true });
    const c = await openTab('c', { offline: true });
    server.persistAfter = null;
    type(b, 'From B');
    type(c, 'From C');
    await shows(a, 'From B');
    await shows(a, 'From C');
    await until(() => expect(server.sent('From')).toHaveLength(1));
    type(a, 'From A');
    await settle();
    expect(server.sent('From')).toHaveLength(1); // the others wait for the verdict
    for (let n = 2; n <= 3; n++) {
      server.persist();
      await until(() => expect(server.sent('From')).toHaveLength(n));
      await settle(40);
      expect(server.sent('From')).toHaveLength(n);
    }
    server.persist();
    await clean(a, b, c);
    for (const text of ['From A', 'From B', 'From C']) expect(saved()).toContain(text);
  });

  it('typed on top of each other, they arrive in an order the server can take', async () => {
    const b = await openTab('b', { offline: true });
    const c = await openTab('c', { offline: true });
    type(b, 'start');
    await shows(c, 'start');
    for (let i = 0; i < 4; i++) {
      const [writer, reader] = i % 2 ? [b, c] : [c, b];
      const t = textAt(writer);
      t.insert(t.length, ` ${writer.name}${i}`);
      if (i === 2) t.delete(0, 5);
      await shows(reader, `${writer.name}${i}`);
    }
    await b.store.compact('d1'); // keeps them apart, and in order
    const a = await openTab('a');
    await clean(a);
    expect(saved()).toContain(' c0 b1 c2 b3');
    expect(saved()).not.toContain('start');
    await reconnect(b, c);
    await clean(b, c);
  });

  it('a page reopened with edits left by two closed tabs sends them apart as well', async () => {
    const b = await openTab('b', { offline: true });
    const c = await openTab('c', { offline: true });
    type(b, 'Left by B');
    type(c, 'Left by C');
    await stored(b);
    await stored(c);
    b.session.destroy();
    c.session.destroy();
    await b.store.compact('d1');
    const again = await openTab('again');
    await clean(again);
    expect(server.sent('Left by')).toHaveLength(2);
    expect(saved()).toContain('Left by B');
    expect(saved()).toContain('Left by C');
  });

  it('typing without a break doesn’t keep another tab’s edits waiting for good', async () => {
    const a = await openTab('a');
    const b = await openTab('b', { offline: true });
    type(a, 'busy');
    const typing = setInterval(() => textAt(a).insert(0, '.'), 5);
    type(b, 'Waiting');
    try {
      await isSaved('Waiting');
    } finally {
      clearInterval(typing);
    }
    await clean(a);
  });

  it('handshakes carry no unconfirmed edits, neither this tab’s nor another’s', async () => {
    const a = await openTab('a');
    const b = await openTab('b', { offline: true });
    server.persistAfter = null;
    type(a, 'Mine');
    await until(() => expect(server.sent('Mine')).toHaveLength(1));
    type(b, 'Theirs');
    await shows(a, 'Theirs');
    server.crash(); // it never stored them
    server.persistAfter = 15;
    await reconnect(a);
    await isSaved('Mine');
    await isSaved('Theirs');
    const answers = server.payloads.filter((p) => p.kind === 'answer');
    expect(answers.length).toBeGreaterThan(1);
    for (const p of answers) expect(p.text).not.toMatch(/Mine|Theirs/);
  });

  it('what a colleague wrote and the server lost comes back to it, on its own', async () => {
    const a = await openTab('a');
    server.persistAfter = null;
    const colleague = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('By a colleague')]);
    colleague.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    const update = Y.encodeStateAsUpdate(colleague);
    Y.applyUpdate(server.doc, update);
    for (const c of server.connections) c.deliver(0, 2, update);
    await shows(a, 'By a colleague');
    textAt(a).insert(0, 'Mine, before. ');
    server.crash();
    server.persistAfter = 15;
    await reconnect(a);
    await isSaved('Mine, before. By a colleague');
    expect(server.sent('By a colleague').map((q) => q.kind)).toEqual(['answer']);
    expect(server.sent('Mine').every((q) => q.kind === 'submission')).toBe(true);
  });
});

describe('a submission is refused', () => {
  it('another tab’s invalid edit: that alone is set aside; this tab’s own, never sent with it, is saved', async () => {
    const a = await openTab('a');
    type(a, 'Saved text');
    await isSaved('Saved text');
    await clean(a);
    server.cut('a');
    const b = await openTab('b', { offline: true });
    await shows(b, 'Saved text');
    type(b, 'BAD');
    await shows(a, 'BAD');
    textAt(a).insert(5, ' Fine'); // later than it, elsewhere: waits for the verdict on it
    await stored(a);
    refuseText('BAD');
    await reconnect(a);
    await superseded(a);
    expect(server.sent('Fine')).toEqual([]);
    a.session.release();
    const again = await openTab('a2');
    await isSaved('Fine');
    await clean(again);
    expect(saved()).not.toContain('BAD');
    expect(await aside(again)).toEqual(['BAD']);
    expect(server.sent('BAD')).toHaveLength(1);
    // Its author comes back: told, and nothing of it is sent.
    await reconnect(b);
    await keptOnDevice(b);
    expect(server.sent('BAD')).toHaveLength(1);
    expect(await aside(again)).toEqual(['BAD']);
  });

  it('this tab’s own: set aside; the other tab’s, that hadn’t been sent, is saved', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    type(a, 'BAD');
    type(b, 'Fine');
    await shows(a, 'Fine');
    refuseText('BAD');
    await reconnect(a);
    await keptOnDevice(a);
    expect(server.sent('Fine')).toEqual([]);
    expect(await aside(a)).toEqual(['BAD']);
    await reconnect(b);
    const again = await openTab('again');
    await isSaved('Fine');
    await clean(again);
    expect(server.sent('BAD')).toHaveLength(1);
  });

  it('a good and a bad edit of the same tab in one submission: both set aside, nothing guessed', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    type(a, 'Good, sent along');
    type(a, 'BAD');
    await shows(b, 'BAD');
    refuseText('BAD');
    await reconnect(b); // sends them for A
    await superseded(b);
    await reconnect(a);
    await keptOnDevice(a);
    const again = await openTab('again');
    await settle();
    expect(server.sent('Good, sent along')).toHaveLength(1);
    expect(shown(again)).toBe('');
    expect((await aside(again)).join()).toContain('Good, sent along');
    expect((await aside(again)).join()).toContain('BAD');
  });

  it.each(['the tab with the small edit', 'the tab with the large one'])(
    'an oversized edit next to a small one, %s first: each judged by itself',
    async (first) => {
      const small = await openTab('small', { offline: true });
      const large = await openTab('large', { offline: true });
      type(large, 'x'.repeat(5_000));
      type(small, 'Small and fine');
      await shows(small, 'xxx');
      await shows(large, 'Small and fine');
      tooLarge(4_000);
      const order = first.includes('small') ? [small, large] : [large, small];
      for (const t of order) {
        await reconnect(t);
        await settle();
      }
      const again = await openTab('again');
      await isSaved('Small and fine');
      await clean(again);
      expect(server.sent('xxx')).toHaveLength(1);
      expect(await aside(again)).toEqual(['x'.repeat(5_000)]);
    },
  );

  it('several edits, only too large together: the whole submission is set aside, none tried again', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    for (let i = 0; i < 5; i++) {
      type(a, `${i}`.repeat(1_000));
      await stored(a);
    }
    await shows(b, '4444');
    tooLarge(4_000);
    await reconnect(b);
    await superseded(b);
    await reconnect(a);
    await keptOnDevice(a);
    const again = await openTab('again');
    await settle();
    expect(server.payloads.filter((p) => p.refused)).toHaveLength(1);
    expect(shown(again)).toBe('');
    const kept = (await aside(again)).join();
    for (let i = 0; i < 5; i++) expect(kept).toContain(`${i}`.repeat(1_000));
  });

  it('typed in one tab on top of another’s refused edit: set aside too, without ever being sent', async () => {
    const b = await openTab('b', { offline: true });
    const a = await openTab('a', { offline: true });
    type(b, 'BAD');
    await shows(a, 'BAD');
    textAt(a).insert(3, ' built on it');
    type(a, 'Unrelated');
    refuseText('BAD');
    await stored(a);
    await reconnect(a);
    await superseded(a);
    a.session.release();
    const again = await openTab('again');
    await settle();
    expect(server.sent('built on it')).toEqual([]);
    expect((await aside(again)).join()).toContain('built on it');
    // Typed in the same tab, after what builds on it: kept as well, whichever way.
    expect(saved() + (await aside(again)).join()).toContain('Unrelated');
  });

  it('refused again and again: each bad edit once, every good one saved', async () => {
    refuseText('BAD');
    const a = await openTab('a');
    for (let i = 0; i < 4; i++) {
      const b = await openTab(`b${i}`, { offline: true });
      type(b, i % 2 ? `BAD ${i}` : `Good ${i}`);
      await stored(b);
      b.session.destroy();
      const holder = tabs.findLast((t) => !t.session.getSnapshot().superseded && t.name !== b.name);
      expect(holder).toBeDefined();
      if (i % 2) {
        await until(() => expect(server.sent(`BAD ${i}`)).toHaveLength(1));
        await until(async () => expect((await aside(a)).join()).toContain(`BAD ${i}`));
        await openTab(`next${i}`);
      } else await isSaved(`Good ${i}`);
    }
    expect(await aside(a)).toEqual(['BAD 1', 'BAD 3']);
    expect(saved()).toContain('Good 0');
    expect(saved()).toContain('Good 2');
  });

  it('edits made after a refusal, in another tab and in a new session, are saved', async () => {
    const a = await openTab('a');
    const b = await openTab('b');
    refuseText('BAD');
    type(a, 'BAD');
    await keptOnDevice(a);
    type(a, 'Typed into a page that has stopped'); // can't be, but isn't sent either
    type(b, 'After, in B');
    const again = await openTab('again');
    type(again, 'After, in a new one');
    await isSaved('After, in B');
    await isSaved('After, in a new one');
    await settle();
    expect(server.sent('has stopped')).toEqual([]);
    expect(server.sent('BAD')).toHaveLength(1);
  });

  it('two more edits of the tab whose edit is on its way: refused with it only if sent with it', async () => {
    const a = await openTab('a');
    refuseText('BAD');
    type(a, 'BAD one');
    type(a, 'Typed in the same moment');
    await keptOnDevice(a);
    await settle();
    expect((await aside(a)).join()).toMatch(/BAD one.*Typed in the same moment/s);
  });
});

describe('no way back in for a refused edit', () => {
  it('the refusal takes time to record: no other tab sends the edit meanwhile', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    const c = await openTab('c', { offline: true });
    type(a, 'BAD');
    await shows(b, 'BAD');
    await shows(c, 'BAD');
    refuseText('BAD');
    const real = b.store.refuse.bind(b.store);
    vi.spyOn(b.store, 'refuse').mockImplementation(async (...args) => {
      await settle(400);
      return real(...args);
    });
    await reconnect(b);
    await until(() => expect(server.sent('BAD')).toHaveLength(1));
    await reconnect(a, c); // its author, and another tab that took it over
    await superseded(b);
    await keptOnDevice(a);
    await superseded(c);
    expect(server.sent('BAD')).toHaveLength(1);
  });

  it('it can’t be recorded at all: while this tab is open, no other sends it', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    type(a, 'BAD');
    await shows(b, 'BAD');
    refuseText('BAD');
    const full = new LocalStoreError('quota', 'full');
    vi.spyOn(a.store, 'refuse').mockRejectedValue(full);
    vi.spyOn(a.store, 'setAside').mockRejectedValue(full);
    // Another tab has no way to know: here even this tab's memory doesn't tell it.
    vi.spyOn(tabSetAside, 'refusedBefore').mockReturnValue(null);
    await reconnect(a);
    await until(() => expect(a.session.getSnapshot().refused?.kept).toBe('tab'));
    await reconnect(b);
    await online(b);
    await settle(300);
    expect(server.sent('BAD')).toHaveLength(1);
    expect(b.session.getSnapshot().pending).toBe(1); // still shown as not saved
  });

  it('three tabs back online at the same moment: each edit is sent by one of them', async () => {
    const list: Tab[] = [];
    for (const n of ['a', 'b', 'c']) list.push(await openTab(n, { offline: true }));
    type(list[0]!, 'BAD');
    type(list[1]!, 'Fine B');
    type(list[2]!, 'Fine C');
    for (const t of list) for (const text of ['BAD', 'Fine B', 'Fine C']) await shows(t, text);
    refuseText('BAD');
    await reconnect(...list);
    await until(async () => expect((await aside(list[0]!)).join()).toContain('BAD'));
    await settle(300);
    expect(server.sent('BAD')).toHaveLength(1);
    const again = await openTab('again');
    await clean(again);
    const kept = saved() + (await aside(again)).join();
    for (const text of ['Fine B', 'Fine C']) expect(kept).toContain(text);
    expect(saved()).not.toContain('BAD');
  });

  it('the connection goes before the answer: sent again only once no other tab was refused it', async () => {
    const a = await openTab('a');
    server.persistAfter = null;
    type(a, 'Unanswered');
    await until(() => expect(server.sent('Unanswered')).toHaveLength(1));
    await stored(a);
    server.crash(); // lost, no verdict
    server.cut('a');
    refuseText('Unanswered');
    const b = await openTab('b'); // restores it from the device, and is refused
    await until(async () => expect((await aside(b)).join()).toBe('Unanswered'));
    await reconnect(a);
    await keptOnDevice(a);
    await settle();
    const [first, second, ...more] = server.sent('Unanswered');
    expect([first?.refused, second?.refused, more]).toEqual([null, 'invalid-content', []]);
  });

  it('taken by the server, then set aside with a later refused one, and lost by the server: not relayed back', async () => {
    const a = await openTab('a');
    const b = await openTab('b');
    server.persistAfter = null;
    type(a, 'Taken first');
    await shows(b, 'Taken first'); // b has it as the server's
    refuseText('BAD');
    type(a, 'BAD');
    await keptOnDevice(a);
    expect((await aside(a)).join()).toContain('Taken first');
    const sent = server.sent('Taken first').length;
    server.crash();
    server.persistAfter = 15;
    await reconnect(b);
    await superseded(b);
    b.session.release();
    const again = await openTab('again');
    await settle();
    expect(server.sent('Taken first')).toHaveLength(sent);
    expect(shown(again)).not.toContain('Taken first');
  });

  it('its owner deleted it: still not sent by a tab that kept it, nor from what is stored', async () => {
    const a = await openTab('a', { offline: true });
    const b = await openTab('b', { offline: true });
    type(a, 'BAD');
    await shows(b, 'BAD');
    refuseText('BAD');
    await reconnect(a);
    await keptOnDevice(a);
    await a.store.dismissSetAside((await a.store.listSetAside())[0]!.id);
    await reconnect(b);
    await superseded(b);
    await openTab('again');
    await settle();
    expect(server.sent('BAD')).toHaveLength(1);
  });

  it('without Web Locks a tab sends only its own; the other’s is saved by its author', async () => {
    removeLocks();
    const a = await openTab('a');
    const b = await openTab('b', { offline: true });
    type(b, 'By B');
    await shows(a, 'By B');
    await settle(200);
    expect(server.sent('By B')).toEqual([]);
    await reconnect(b);
    await isSaved('By B');
    await clean(a, b);
    expect(server.payloads.filter((p) => p.text.includes('By B'))[0]!.from).toBe('b');
  });
});

describe('on the edge', () => {
  it('several edits of another tab refused together: all of them are set aside, none is tried again', async () => {
    const a = await openTab('a');
    type(a, 'Saved text');
    await clean(a);
    const b = await openTab('b', { offline: true });
    server.cut('a');
    // Three edits, stored one by one; which of them the server minded, it doesn't say.
    for (const text of ['Good one', 'BAD', 'Good two']) {
      type(b, text);
      await stored(b);
      await shows(a, text);
    }
    refuseText('BAD');
    await reconnect(a);
    await superseded(a);
    const kept = (await aside(a)).join('\n');
    for (const text of ['Good one', 'BAD', 'Good two']) expect(kept).toContain(text);
    a.session.release();
    const next = await openTab('next');
    await clean(next);
    await settle(300);
    for (const text of ['Good one', 'Good two']) expect(server.sent(text)).toHaveLength(1);
    expect(shown(next)).not.toContain('Good');
  });

  it('server text on the device that holds a refused edit isn’t used: the page comes from the server', async () => {
    const a = await openTab('a');
    type(a, 'Kept by the server');
    await clean(a);
    server.persistAfter = null;
    type(a, 'Taken first');
    await until(() => expect(server.sent('Taken first')).toHaveLength(1));
    refuseText('BAD');
    type(a, 'BAD');
    await keptOnDevice(a);
    // The server still has what it took, and a page opened now stores it as the server's.
    const b = await openTab('b');
    await shows(b, 'Taken first');
    const serverRows = async () =>
      (await b.store.loadDoc('d1'))?.rows
        .filter((r) => !r.local)
        .map((r) => new TextDecoder().decode(r.update))
        .join() ?? '';
    await until(async () => expect(await serverRows()).toContain('Taken first'));
    b.session.destroy();
    server.crash(); // it never stored it
    server.persistAfter = 15;
    const again = await openTab('again', { offline: true });
    await settle();
    expect(shown(again)).not.toContain('Taken first');
    await reconnect(again);
    await shows(again, 'Kept by the server');
    expect(server.sent('Taken first')).toHaveLength(1);
    expect(again.session.getSnapshot().superseded).toBe(false);
  });

  it('an edit typed after another tab deleted the page’s copy is stored at once, not with the next', async () => {
    const a = await openTab('a');
    type(a, 'Saved text');
    await clean(a);
    server.cut('a');
    await a.store.deleteDoc('d1', { discardUnsynced: true });
    type(a, 'Typed after');
    await stored(a);
    const rows = (await a.store.loadDoc('d1'))!.localUpdates.map((u) =>
      new TextDecoder().decode(u),
    );
    expect(rows.join()).toContain('Typed after');
  });

  it('having saved another tab’s edits, a tab leaves the next ones to it once it is back', async () => {
    const a = await openTab('a');
    const b = await openTab('b', { offline: true });
    type(b, 'First');
    await isSaved('First');
    await clean(a, b);
    await reconnect(b);
    await online(b);
    type(b, 'Second');
    await isSaved('Second');
    await clean(b);
    expect(server.sent('Second').map((p) => p.from)).toEqual(['b']);
  });

  it('a keystroke while the session gives way to a new one is kept', async () => {
    const a = await openTab('a');
    type(a, 'Saved text');
    await clean(a);
    server.cut('a');
    const b = await openTab('b', { offline: true });
    type(b, 'BAD');
    await shows(a, 'BAD');
    refuseText('BAD');
    const real = a.store.refuse.bind(a.store);
    vi.spyOn(a.store, 'refuse').mockImplementationOnce(async (...args) => {
      const done = await real(...args);
      vi.spyOn(a.store, 'appendUpdate').mockRejectedValue(new LocalStoreError('quota', 'full'));
      textAt(a).insert(0, 'Last key. ');
      return done;
    });
    await reconnect(a);
    await keptOnDevice(a);
    expect(a.session.getSnapshot().superseded).toBe(false);
    expect((await aside(a)).join()).toContain('Last key. ');
  });

  it('left without the refused edit it was typed on: set aside, never sent alone', async () => {
    const b = await openTab('b', { offline: true });
    type(b, 'BAD');
    await stored(b);
    const d = new Y.Doc();
    for (const u of (await b.store.loadDoc('d1'))!.updates) Y.applyUpdate(d, u);
    const before = Y.encodeStateVector(d);
    ((d.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(
      3,
      ' orphan',
    );
    refuseText('BAD');
    await reconnect(b);
    await keptOnDevice(b);
    // From a tab that crashed before it knew.
    await b.store.appendUpdate('d1', 'w1', Y.encodeStateAsUpdate(d, before), true, null, {
      by: 'x',
    });
    const again = await openTab('again');
    await superseded(again);
    expect(server.sent('orphan')).toEqual([]);
    expect((await aside(b)).join()).toContain('orphan');
    const next = await openTab('next');
    await clean(next);
  });

  it('stored rows that need each other don’t keep what can’t be saved waiting', async () => {
    // Two people wrote inside each other's text, and each one's part was stored as one row.
    const [x, y] = [new Y.Doc(), new Y.Doc()];
    const line = (d: Y.Doc) =>
      (d.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('one')]);
    x.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    Y.applyUpdate(y, Y.encodeStateAsUpdate(x));
    line(y).insert(3, ' two');
    const theirs = Y.encodeStateAsUpdate(y, Y.encodeStateVector(x));
    Y.applyUpdate(x, theirs);
    line(x).insert(7, ' three');
    const all = Y.encodeStateAsUpdate(x);
    Y.applyUpdate(server.doc, all);
    // And an edit typed on one that was refused, left by a tab that is gone.
    const z = new Y.Doc();
    Y.applyUpdate(z, all);
    line(z).insert(0, 'refused ');
    const before = Y.encodeStateVector(z);
    line(z).insert(8, 'orphan ');
    const a = await openTab('a', { offline: true });
    const { store } = a;
    a.session.destroy();
    const only = (client: number) => {
      const { structs } = Y.decodeUpdate(all);
      const other = structs.find((s) => s.id.client !== client)!.id.client;
      const sv = new Map([[other, Y.getState(x.store, other)]]);
      return Y.encodeStateAsUpdate(x, Y.encodeStateVector(sv));
    };
    await store.appendUpdate('d1', 'w1', only(x.clientID), false, null);
    await store.appendUpdate('d1', 'w1', only(y.clientID), false, null);
    await store.appendUpdate('d1', 'w1', Y.encodeStateAsUpdate(z, before), true, null, { by: 'x' });
    const again = await openTab('again');
    await superseded(again);
    expect((await aside(a)).join()).toContain('orphan');
    const next = await openTab('next');
    await clean(next);
    expect(shown(next)).toContain('one two three');
    expect(server.sent('orphan')).toEqual([]);
  });

  it('compaction keeps an unsaved edit and the server text around it in order', async () => {
    const a = await openTab('a');
    server.persistAfter = null;
    type(a, 'Mine');
    await until(() => expect(server.sent('Mine')).toHaveLength(1));
    const { connections } = server;
    const colleague = new Y.Doc();
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(server.doc));
    const sv = Y.encodeStateVector(colleague);
    const p = colleague.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement;
    (p.get(0) as Y.XmlText).insert(4, ' and theirs');
    const update = Y.encodeStateAsUpdate(colleague, sv);
    Y.applyUpdate(server.doc, update);
    for (const c of connections) c.deliver(0, 2, update);
    await shows(a, 'Mine and theirs');
    textAt(a).insert(15, ' and mine again');
    await stored(a);
    await until(async () => expect((await a.store.loadDoc('d1'))!.rows.length).toBeGreaterThan(2));
    await a.store.compact('d1');
    const page = new Y.Doc();
    for (const { update: u } of (await a.store.loadDoc('d1'))!.rows) {
      Y.applyUpdate(page, u);
      expect(page.store.pendingStructs).toBeNull(); // each stands on those before it
    }
    expect(page.getXmlFragment(DOCUMENT_FRAGMENT).toString()).toContain(
      'Mine and theirs and mine again',
    );
  });

  it('a colleague’s text on top of an edit the server lost: both go back, in order, apart', async () => {
    const a = await openTab('a');
    server.persistAfter = null;
    type(a, 'Mine');
    await until(() => expect(server.sent('Mine')).toHaveLength(1));
    const colleague = new Y.Doc();
    Y.applyUpdate(colleague, Y.encodeStateAsUpdate(server.doc));
    const sv = Y.encodeStateVector(colleague);
    const t = (colleague.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement).get(0);
    (t as Y.XmlText).insert(4, ' and theirs');
    const update = Y.encodeStateAsUpdate(colleague, sv);
    Y.applyUpdate(server.doc, update);
    for (const c of server.connections) c.deliver(0, 2, update);
    await shows(a, 'Mine and theirs');
    textAt(a).insert(15, ' and mine again');
    await stored(a);
    await until(async () =>
      expect((await a.store.loadDoc('d1'))!.updates.length).toBeGreaterThan(2),
    );
    a.session.destroy();
    server.crash();
    server.persistAfter = 15;
    const again = await openTab('again');
    await isSaved('Mine and theirs and mine again');
    await clean(again);
  });
});

describe('random histories with refusals', () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'seed %i: tabs come, go, lose the connection, the server crashes and refuses; nothing refused returns, nothing is lost',
    async (seed) => {
      const rnd = random(seed);
      const typed: string[] = [];
      refuseText('BAD');
      let n = 0;
      let open = [await openTab(`t${n++}`), await openTab(`t${n++}`)];
      for (let i = 0; i < 40; i++) {
        // A session that ended gives way to a new one, as in the editor.
        for (const t of [...open]) {
          const s = t.session.getSnapshot();
          if (!s.superseded && (!s.refused || s.refused.kept === 'saving')) continue;
          t.session.release();
          open = open.filter((o) => o !== t);
          open.push(await openTab(`t${n++}`, { offline: rnd() < 0.3 }));
        }
        const t = open[Math.floor(rnd() * open.length)]!;
        const what = rnd();
        const usable = () => {
          const s = t.session.getSnapshot();
          return !s.superseded && !s.refused && !s.unverified && !s.readOnly;
        };
        if (what < 0.55 && usable()) {
          const text = `<${rnd() < 0.15 ? 'BAD' : 'ok'}${seed}.${i}>`;
          typed.push(text);
          const at = Math.floor(rnd() * (fragment(t).length + 1));
          if (rnd() < 0.5 && fragment(t).length > 0) {
            const inside = textAt(t, Math.min(at, fragment(t).length - 1));
            inside.insert(rnd() < 0.5 ? 0 : inside.length, text);
          } else {
            const p = new Y.XmlElement('paragraph');
            p.push([new Y.XmlText(text)]);
            fragment(t).insert(at, [p]);
          }
          await until(() => {
            const { local, pending } = t.session.getSnapshot();
            expect(local === 'stored' || pending === 0 || !usable()).toBe(true);
          });
        } else if (what < 0.65) server.cut(t.name);
        else if (what < 0.8) await reconnect(...open);
        else if (what < 0.86) server.crash();
        else if (what < 0.92) await t.store.compact('d1').catch(() => {});
        else if (open.length > 1) {
          t.session.destroy();
          open = open.filter((o) => o !== t);
        } else open.push(await openTab(`t${n++}`));
        await settle(rnd() * 25);
      }
      for (const t of open) t.session.destroy();
      server.restore();
      // Opened until everything has had its verdict.
      for (let i = 0; i < 12; i++) {
        const last = await openTab(`end${i}`);
        await until(() => {
          const s = last.session.getSnapshot();
          expect(s.pending === 0 || s.superseded || s.refused?.kept === 'device').toBe(true);
        });
        const s = last.session.getSnapshot();
        const done = s.pending === 0 && !s.superseded && !s.refused;
        last.session.destroy();
        if (done) break;
        expect(i).toBeLessThan(11);
      }
      const kept = (await aside(tabs.at(-1)!)).join('\n');
      for (const text of typed) {
        if (text.startsWith('<BAD')) expect(saved()).not.toContain(text);
        expect(saved() + kept).toContain(text.slice(1, -1));
      }
    },
    40_000,
  );
});
