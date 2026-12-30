/**
 * One page open in several tabs (Phase 6 M5): real CollabSessions, each with its own connection to
 * one user's store, as tabs have. The sockets never open; what would be sent is read from the
 * provider.
 */
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { installLocks } from '../../test/locks';
import { heldEdits } from '../local/held-edits';
import { LocalStoreError } from '../local/idb';
import { plainText } from '../local/refused';
import { ADOPT_AFTER_MS } from '../local/tab-sync';
import { tabSetAside } from '../local/tab-set-aside';
import { LocalUserStore } from '../local/user-store';

vi.mock('../auth/token-store', () => ({
  getAccessToken: () => ({ token: 'access-1', expiresAt: Date.now() + 15 * 60_000 }),
  isExpiring: () => false,
  onAccessTokenChange: () => () => {},
}));
const bus = vi.hoisted(() => ({ listeners: new Set<(m: { type: string }) => void>() }));
vi.mock('../auth/session', () => ({
  refreshSession: vi.fn(),
  subscribe: (l: (m: { type: string }) => void) => {
    bus.listeners.add(l);
    return () => bus.listeners.delete(l);
  },
}));

import { CollabSession } from './session';

class SilentSocket {
  readyState = 0;
  binaryType = 'arraybuffer';
  constructor(readonly url: string) {}
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {
    this.readyState = 3;
  }
}
type Internals = {
  onRefused(reason: string): void;
  onStateless(payload: string): void;
  connected: boolean;
  loaded: boolean;
  readOnly: boolean;
  update(): void;
  token(): Promise<string>;
  tabs: { look(): void; started: boolean };
};
const inner = (s: CollabSession) => s as unknown as Internals;

let factory: IDBFactory;
let stores: LocalUserStore[] = [];
let sessions: CollabSession[] = [];
let removeLocks: () => void;

beforeEach(() => {
  factory = new IDBFactory();
  removeLocks = installLocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  sessions.forEach((s) => s.destroy());
  stores.forEach((s) => s.close());
  sessions = [];
  stores = [];
  tabSetAside.discard('u1');
  heldEdits.discard('u1');
  removeLocks();
  vi.restoreAllMocks();
});

async function connection(userId = 'u1') {
  const s = (await LocalUserStore.open({ factory, userId, create: () => true }))!;
  stores.push(s);
  return s;
}
/** A tab: its own connection, the page loaded with edit access, then offline unless told. */
async function tab(o: { online?: boolean; documentId?: string; userId?: string } = {}) {
  const userId = o.userId ?? 'u1';
  const store = await connection(userId);
  const session = new CollabSession({
    workspaceId: 'w1',
    documentId: o.documentId ?? 'd1',
    userId,
    title: 'Plans',
    color: '#e11d48',
    url: 'ws://collab.test',
    WebSocketPolyfill: SilentSocket,
    random: () => 0,
    localStore: Promise.resolve(store),
  });
  sessions.push(session);
  Object.assign(inner(session), { connected: o.online ?? false, loaded: true, readOnly: false });
  inner(session).update();
  await vi.waitFor(() => expect(inner(session).tabs.started).toBe(true)); // its own copy is read
  return { session, store };
}
const fragment = (s: CollabSession) => s.doc.getXmlFragment(DOCUMENT_FRAGMENT);
function type(s: CollabSession, text: string) {
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText(text)]);
  fragment(s).push([p]);
}
const shown = (s: CollabSession) => fragment(s).toString();
const ackOf = (doc: Y.Doc) => btoa(String.fromCharCode(...Y.encodeSnapshot(Y.snapshot(doc))));
const persisted = (s: CollabSession, doc = s.doc) =>
  inner(s).onStateless(JSON.stringify({ type: 'persisted', snapshot: ackOf(doc) }));
const stored = (s: CollabSession) => vi.waitFor(() => expect(s.getSnapshot().local).toBe('stored'));
const shows = (s: CollabSession, text: string) =>
  vi.waitFor(() => expect(shown(s)).toContain(text), { timeout: 3_000 });
const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const aside = async (store: LocalUserStore) =>
  (await store.listSetAside()).map((e) => plainText(e.content)).sort();
/** Everything the page would send from now on. */
function outgoing(s: CollabSession) {
  const sent: string[] = [];
  s.provider.on('outgoingMessage', (m: { message: { toUint8Array(): Uint8Array } }) =>
    sent.push(new TextDecoder().decode(m.message.toUint8Array())),
  );
  return () => sent.join('\n');
}

describe('edits between tabs', () => {
  it('without a connection, each tab shows what the others type, and owes it to the server', async () => {
    const a = await tab();
    const b = await tab();
    const c = await tab();
    type(a.session, 'From A');
    type(b.session, 'From B');
    for (const t of [a, b, c]) {
      await shows(t.session, 'From A');
      await shows(t.session, 'From B');
    }
    expect(shown(a.session)).toBe(shown(b.session));
    expect(shown(b.session)).toBe(shown(c.session));
    // Nothing is claimed saved: each tab counts them until the server confirms.
    for (const t of [a, b, c]) expect(t.session.getSnapshot().pending).toBe(2);
  });

  it('two tabs editing the same words converge, losing neither’s', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'shared');
    await shows(b.session, 'shared');
    const text = (s: CollabSession) => (fragment(s).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text(a.session).insert(3, 'AAA');
    text(b.session).insert(3, 'BBB');
    await shows(a.session, 'BBB');
    await shows(b.session, 'AAA');
    expect(shown(a.session)).toBe(shown(b.session));
    expect(shown(a.session)).toMatch(/sha(AAABBB|BBBAAA)red/);
  });

  it('an edit is applied once, however often another tab hears of it', async () => {
    const a = await tab();
    const b = await tab();
    const applied = vi.fn();
    b.session.doc.on('update', applied);
    type(a.session, 'Once');
    await shows(b.session, 'Once');
    for (let i = 0; i < 5; i++) {
      inner(b.session).tabs.look();
      await settle(20);
    }
    await a.store.compact('d1'); // the same edits again, under other keys
    inner(b.session).tabs.look();
    await settle();
    expect(applied).toHaveBeenCalledTimes(1);
    expect(shown(b.session).match(/Once/g)).toHaveLength(1);
    expect(b.session.getSnapshot().pending).toBe(1);
  });

  it('what another tab took over is not stored a second time', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Stored once');
    await shows(b.session, 'Stored once');
    await settle();
    expect((await a.store.loadDoc('d1'))!.updates).toHaveLength(1);
  });

  it('a connected tab sends what an offline one typed; the confirmation reaches both', async () => {
    const online = await tab({ online: true });
    const offline = await tab();
    await settle(); // both have read their own copy
    const sent = outgoing(online.session);
    type(offline.session, 'Typed offline');
    await shows(online.session, 'Typed offline');
    expect(sent()).toContain('Typed offline');
    expect(offline.session.getSnapshot().pending).toBe(1);
    persisted(online.session);
    await vi.waitFor(() => expect(offline.session.getSnapshot().pending).toBe(0));
    expect((await online.store.loadDoc('d1'))!.record.unsynced).toBe(false);
  });

  it('a confirmation that doesn’t cover an edit leaves it unsaved in every tab', async () => {
    const online = await tab({ online: true });
    const offline = await tab();
    await settle();
    const before = new Y.Doc();
    type(offline.session, 'Not there yet');
    await shows(online.session, 'Not there yet');
    persisted(online.session, before);
    await settle();
    expect(offline.session.getSnapshot().pending).toBe(1);
    expect(online.session.getSnapshot().pending).toBe(1);
  });

  it('an offline tab gets what the server sent a connected one, not counted as unsaved', async () => {
    const online = await tab({ online: true });
    const offline = await tab();
    const other = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('By a colleague')]);
    other.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    Y.applyUpdate(online.session.doc, Y.encodeStateAsUpdate(other), online.session.provider);
    await shows(offline.session, 'By a colleague');
    expect(offline.session.getSnapshot().pending).toBe(0);
  });

  it('losing its connection, a tab gets at once from the others what the server had yet to send', async () => {
    const a = await tab({ online: true });
    const b = await tab({ online: true });
    const other = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('Only one got this')]);
    other.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    Y.applyUpdate(a.session.doc, Y.encodeStateAsUpdate(other), a.session.provider);
    await settle(400);
    expect(shown(b.session)).toBe(''); // connected: that is the server's to send
    b.session.provider.configuration.onStatus({ status: 'disconnected' } as never);
    await shows(b.session, 'Only one got this');
    expect(b.session.getSnapshot().pending).toBe(0);
  });

  it('different pages stay apart, and so do different users', async () => {
    const a = await tab();
    const page = await tab({ documentId: 'd2' });
    const user = await tab({ userId: 'u2' });
    type(a.session, 'Only here');
    await stored(a.session);
    await settle();
    expect(shown(page.session)).toBe('');
    expect(shown(user.session)).toBe('');
    expect(await user.store.loadDoc('d1')).toBeNull();
  });

  it('nothing of the page is put on the channel', async () => {
    const heard: unknown[] = [];
    const channel = new BroadcastChannel('syncspace-page:u1:d1');
    channel.onmessage = (e) => heard.push(e.data);
    const a = await tab();
    type(a.session, 'Secret');
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0));
    channel.close();
    expect(new Set(heard)).toEqual(new Set(['changed']));
  });

  it('a tab that can’t store its edits keeps them to itself: no other tab has them', async () => {
    const a = await tab();
    const b = await tab();
    await settle();
    vi.spyOn(a.store, 'appendUpdate').mockRejectedValue(new LocalStoreError('quota', 'full'));
    type(a.session, 'Not on the device');
    await vi.waitFor(() => expect(a.session.getSnapshot().local).toBe('failed'));
    await settle();
    expect(shown(b.session)).toBe('');
  });

  it('a view-only tab takes no unsaved edits from another', async () => {
    const a = await tab();
    const b = await tab({ online: true });
    inner(b.session).onStateless(
      JSON.stringify({ type: 'access', access: 'VIEW', readOnly: true }),
    );
    type(a.session, 'Not yours to send');
    await stored(a.session);
    await settle(400);
    expect(shown(b.session)).toBe('');
    expect(b.session.getSnapshot().pending).toBe(0);
  });
});

describe('tabs that go away', () => {
  it('what a connected tab is sending is left to it, and taken over once it has gone quiet', async () => {
    const a = await tab({ online: true });
    const b = await tab({ online: true });
    await settle();
    const sent = outgoing(b.session);
    type(a.session, 'Then it crashed');
    await stored(a.session);
    await settle(400);
    expect(shown(b.session)).toBe('');
    a.session.destroy(); // no goodbye, nothing sent
    // Being told to look a few times, then nothing more, doesn't put it off.
    for (let i = 0; i < 4; i++) {
      inner(b.session).tabs.look();
      await settle(300);
    }
    await vi.waitFor(() => expect(sent()).toContain('Then it crashed'), {
      timeout: ADOPT_AFTER_MS + 1_500,
    });
    expect(b.session.getSnapshot().pending).toBe(1);
  });

  it('one tab closing leaves the other working, with everything', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Last words');
    await stored(a.session);
    a.session.destroy();
    a.store.close();
    await shows(b.session, 'Last words');
    type(b.session, 'Still here');
    await stored(b.session);
    const c = await tab();
    await shows(c.session, 'Last words');
    await shows(c.session, 'Still here');
  });

  it('back after a long time, a tab catches up with everything stored meanwhile', async () => {
    const a = await tab();
    const b = await tab();
    await settle();
    const read = vi
      .spyOn(b.store, 'readPage')
      .mockRejectedValue(new LocalStoreError('unknown', ''));
    for (let i = 0; i < 30; i++) type(a.session, `Line ${i}.`);
    await stored(a.session);
    await a.store.compact('d1');
    await settle();
    expect(shown(b.session)).toBe('');
    read.mockRestore();
    document.dispatchEvent(new Event('visibilitychange'));
    await shows(b.session, 'Line 29.');
    expect(shown(b.session)).toBe(shown(a.session));
  });

  it('signing out ends every tab; a late edit neither spreads nor is stored for anyone else', async () => {
    const a = await tab();
    const b = await tab();
    await settle();
    for (const l of [...bus.listeners]) l({ type: 'logout' });
    expect(a.session.getSnapshot()).toMatchObject({ status: 'signed-out', readOnly: true });
    expect(b.session.getSnapshot()).toMatchObject({ status: 'signed-out', readOnly: true });
    type(a.session, 'Too late');
    await settle();
    expect(shown(b.session)).toBe('');
    expect(await inner(b.session).token()).toBe('');
  });

  it('the session ends with unsaved edits in two tabs: both are kept, once, for the same person', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Typed in A');
    type(b.session, 'Typed in B');
    for (const l of [...bus.listeners]) l({ type: 'logout' }); // at once: nothing is stored yet
    await vi.waitFor(() => expect(heldEdits.any()).toBe(false)); // on the device now
    const again = await tab();
    await shows(again.session, 'Typed in A');
    await shows(again.session, 'Typed in B');
    expect(shown(again.session).match(/Typed in/g)).toHaveLength(2);
    expect(again.session.getSnapshot().pending).toBeGreaterThan(0);
    expect(await inner(again.session).token()).toBe('access-1');
  });
});

describe('refused edits, with several tabs', () => {
  it('content refused in one tab: the other goes on without it, keeping its own edits', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Refused');
    type(b.session, 'Fine');
    await shows(a.session, 'Fine');
    await shows(b.session, 'Refused');
    inner(a.session).onRefused('invalid-content');
    await vi.waitFor(() => expect(a.session.getSnapshot().refused?.kept).toBe('device'));
    expect(await aside(a.store)).toEqual(['Refused']);
    // B holds it in its document: it sends nothing, and ends.
    expect(await inner(b.session).token()).toBe('');
    await vi.waitFor(() => expect(b.session.getSnapshot().superseded).toBe(true));
    expect(b.session.getSnapshot().refused).toBeUndefined();
    b.session.release();
    const again = await tab();
    await shows(again.session, 'Fine');
    expect(shown(again.session)).not.toContain('Refused');
    expect(await inner(again.session).token()).toBe('access-1');
    expect(await aside(a.store)).toEqual(['Refused']);
  });

  it('typed on top of the other tab’s refused edit, before or after: set aside too, never sent', async () => {
    for (const when of ['before', 'after'] as const) {
      const documentId = `page-${when}`;
      const a = await tab({ documentId });
      const b = await tab({ documentId });
      const more = () =>
        ((fragment(b.session).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(7, ' and more');
      type(a.session, 'Refused');
      await shows(b.session, 'Refused');
      if (when === 'before') more();
      await stored(b.session);
      inner(a.session).onRefused('too-large');
      await vi.waitFor(() => expect(a.session.getSnapshot().refused?.kept).toBe('device'));
      if (when === 'after') more();
      expect(await inner(b.session).token()).toBe('');
      await vi.waitFor(() => {
        const { refused, superseded } = b.session.getSnapshot();
        expect(superseded || refused?.kept === 'device').toBe(true);
      });
      const again = await tab({ documentId });
      await settle();
      expect(shown(again.session)).toBe('');
      expect((await aside(a.store)).join()).toContain('and more');
    }
  });

  it.each([
    ['the tab with the small edit first', true],
    ['the tab with the large one first', false],
  ])(
    'both refused over one tab’s oversized edit (%s): only that one is set aside',
    async (_, smallFirst) => {
      const a = await tab();
      const b = await tab();
      const big = 'x'.repeat(5_000);
      type(a.session, big);
      type(b.session, 'Small and fine');
      await shows(a.session, 'Small and fine');
      await shows(b.session, big);
      for (const t of smallFirst ? [b, a] : [a, b]) {
        inner(t.session).onRefused('too-large');
        await settle();
      }
      await vi.waitFor(() => expect(b.session.getSnapshot().superseded).toBe(true));
      await vi.waitFor(() => expect(a.session.getSnapshot().refused?.kept).toBe('device'));
      expect(await aside(a.store)).toEqual([big]);
      const again = await tab();
      await shows(again.session, 'Small and fine');
      expect(shown(again.session)).not.toContain(big);
      expect(await inner(again.session).token()).toBe('access-1');
    },
  );

  it('refused with nothing of its own: a tab goes on without the other’s edit by itself', async () => {
    const a = await tab();
    const b = await tab({ online: true });
    type(a.session, 'Bad');
    await shows(b.session, 'Bad');
    inner(b.session).onRefused('invalid-content');
    await vi.waitFor(() => expect(b.session.getSnapshot().superseded).toBe(true));
    expect(await aside(b.store)).toEqual(['Bad']);
    expect(await inner(a.session).token()).toBe(''); // nor does its author send it
  });

  it('access lost in one tab: what it had sent for the other was refused as well', async () => {
    const a = await tab();
    const b = await tab();
    type(b.session, 'Sent by A');
    await shows(a.session, 'Sent by A');
    inner(a.session).onRefused('access-revoked');
    await vi.waitFor(() => expect(a.session.getSnapshot().refused?.kept).toBe('device'));
    expect(await inner(b.session).token()).toBe(''); // access may be back: still not sent
    await vi.waitFor(() =>
      expect(b.session.getSnapshot().refused).toMatchObject({ reason: 'access-revoked' }),
    );
    expect(await aside(a.store)).toEqual(['Sent by A']);
  });

  it('a connected tab holding refused edits stops at once', async () => {
    const a = await tab();
    const b = await tab({ online: true });
    await settle();
    type(a.session, 'Bad');
    await shows(b.session, 'Bad');
    inner(a.session).onRefused('invalid-content');
    await vi.waitFor(() => expect(b.session.getSnapshot().superseded).toBe(true));
  });

  it('the refusals can’t be read: a tab takes nothing over, and sends nothing it took', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Taken before');
    await shows(b.session, 'Taken before');
    vi.spyOn(b.store, 'readPage').mockRejectedValue(new LocalStoreError('unknown', 'disk'));
    vi.spyOn(b.store, 'refusedBefore').mockRejectedValue(new LocalStoreError('unknown', 'disk'));
    type(a.session, 'Not taken');
    await stored(a.session);
    void inner(b.session).token();
    await vi.waitFor(() => expect(b.session.getSnapshot().status).toBe('unverified'), {
      timeout: 4_000,
    });
    expect(shown(b.session)).not.toContain('Not taken');
    expect(b.session.getSnapshot().unverified).toBeDefined(); // shown, to be copied
    expect(shown(b.session)).toContain('Taken before');
  });

  it('letting go of another tab’s refused edit fails: everything here is set aside, not lost', async () => {
    const a = await tab();
    const b = await tab();
    type(a.session, 'Refused');
    type(b.session, 'Mine');
    await shows(b.session, 'Refused');
    await stored(b.session);
    inner(a.session).onRefused('invalid-content');
    await vi.waitFor(() => expect(a.session.getSnapshot().refused?.kept).toBe('device'));
    vi.spyOn(b.store, 'refuse').mockRejectedValue(new LocalStoreError('unknown', 'disk'));
    vi.spyOn(b.store, 'setAside').mockRejectedValue(new LocalStoreError('unknown', 'disk'));
    expect(await inner(b.session).token()).toBe('');
    await vi.waitFor(() => expect(b.session.getSnapshot().refused?.kept).toBe('tab'));
    expect(b.session.getSnapshot()).toMatchObject({ status: 'cannot-save', superseded: false });
    expect(plainText(tabSetAside.list('u1')[0]!.content)).toContain('Mine');
  });
});

describe('a copy deleted under an open tab', () => {
  it('is not brought back: only this tab’s own unsaved edits are stored, until they are saved', async () => {
    const a = await tab({ online: true });
    const page = new Y.Doc();
    const p = new Y.XmlElement('paragraph');
    p.push([new Y.XmlText('Page text')]);
    page.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    Y.applyUpdate(a.session.doc, Y.encodeStateAsUpdate(page), a.session.provider);
    const other = await connection();
    await vi.waitFor(async () => expect(await other.loadDoc('d1')).not.toBeNull());
    await other.refuse('d1', { reason: 'not-found', workspaceId: 'w1' });

    p.push([new Y.XmlText(' and later')]);
    Y.applyUpdate(a.session.doc, Y.encodeStateAsUpdate(page), a.session.provider);
    await settle();
    expect(await other.loadDoc('d1')).toBeNull();

    type(a.session, 'My edit');
    await stored(a.session);
    const kept = (await other.loadDoc('d1'))!;
    expect(kept.record).toMatchObject({ partial: true, unsynced: true });
    // What the server sends after that isn't stored either.
    p.push([new Y.XmlText(' and last')]);
    Y.applyUpdate(a.session.doc, Y.encodeStateAsUpdate(page), a.session.provider);
    await settle();
    expect((await other.loadDoc('d1'))!.updates).toHaveLength(1);
    const text = kept.updates.map((u) => new TextDecoder().decode(u)).join();
    expect(text).toContain('My edit');
    expect(text).not.toContain('Page text');
    persisted(a.session);
    await vi.waitFor(async () => expect(await other.loadDoc('d1')).toBeNull());
  });
});
