import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Extension, Server } from '@hocuspocus/server';
import { afterEach, describe, expect, it } from 'vitest';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { contentText, sleep, TestClient, waitFor } from './support/client.js';

/**
 * Hocuspocus contract (Phase 5 M2a; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §7).
 *
 * The signed Redis fan-out relies on behaviour of `@hocuspocus/server` that is not part of its
 * documented API: which transaction origins run the store hooks, when `onChange` sees an update,
 * the order of the load hooks, how awareness from another instance is handled, and so on. Each
 * test below pins one of those behaviours (H1–H12) against a bare Hocuspocus server with a probe
 * extension (no SyncSpace extensions), so an upgrade that changes any of them fails here, not in
 * production. The version guard at the end makes every upgrade a deliberate, re-verified change.
 */

/** The `@hocuspocus/server` minor version these internals were verified against. */
const VERIFIED_HOCUSPOCUS = /^4\.10\.\d+$/;

type Origin = Record<string, unknown>;

interface Probe extends Extension {
  changes: Array<{ origin: unknown; update: Uint8Array }>;
  stores: Array<{ origin: unknown }>;
  awareness: Array<{ origin: unknown }>;
  order: string[];
  unloaded: Array<{ documentName: string; stillOpen: boolean }>;
}

let server: Server | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.disconnect().catch(() => undefined);
  await server?.destroy();
  server = undefined;
});

function probe(extra: Partial<Extension> = {}): Probe {
  const p: Probe = {
    extensionName: 'contract-probe',
    priority: 500,
    changes: [],
    stores: [],
    awareness: [],
    order: [],
    unloaded: [],
    async onChange({ transactionOrigin, update }) {
      p.changes.push({ origin: transactionOrigin, update });
    },
    async onStoreDocument({ lastTransactionOrigin }) {
      p.stores.push({ origin: lastTransactionOrigin });
    },
    async onAwarenessUpdate({ transactionOrigin }) {
      p.awareness.push({ origin: transactionOrigin });
    },
    async afterUnloadDocument({ documentName, instance }) {
      p.unloaded.push({ documentName, stillOpen: instance.documents.has(documentName) });
    },
    ...extra,
  };
  return p;
}

async function start(extensions: Extension[], opts: { debounce?: number } = {}): Promise<string> {
  server = new Server({
    port: 0,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    debounce: opts.debounce ?? 30,
    maxDebounce: 200,
    unloadImmediately: true,
    extensions,
  });
  await server.listen();
  return `ws://127.0.0.1:${server.address.port}`;
}

async function open(url: string, name: string): Promise<TestClient> {
  const c = await TestClient.open(url, name, 'unused-token');
  clients.push(c);
  return c;
}

/** An update that types `text` into the shared test paragraph (valid editor content). */
function typing(text: string, base?: Y.Doc): Uint8Array {
  const d = new Y.Doc();
  if (base) Y.applyUpdate(d, Y.encodeStateAsUpdate(base));
  const before = Y.encodeStateVector(d);
  d.transact(() => contentText(d).insert(0, text));
  return Y.encodeStateAsUpdate(d, before);
}

/** onChange hooks run on a promise chain (a microtask later), so wait for the one with `origin`. */
async function changeWith(p: Probe, origin: unknown): Promise<void> {
  await waitFor(() => p.changes.some((x) => x.origin === origin), 2_000, 'onChange');
}

function liveDocument(name: string) {
  const doc = server!.hocuspocus.documents.get(name);
  if (!doc) throw new Error(`document ${name} is not open`);
  return doc;
}

describe('Hocuspocus contract (M2a)', () => {
  it('H1/H2: store hooks by origin, and onChange always sees the exact origin object', async () => {
    const p = probe();
    const url = await start([p]);
    const name = 'contract-h1';
    const c = await open(url, name);
    const doc = liveDocument(name);

    // A connection's write (`connection` origin): onChange, then one (debounced) store.
    c.type('a');
    await waitFor(() => p.stores.length === 1, 2_000, 'store after a connection write');
    const fromConnection = p.changes.at(-1)!.origin as Origin;
    expect(fromConnection.source).toBe('connection');

    // `local` with skipStoreHooks: onChange with the identical object, and no store.
    const skip = { source: 'local', skipStoreHooks: true, context: { fanout: true } };
    Y.applyUpdate(doc, typing('b', doc), skip);
    await changeWith(p, skip);
    await sleep(300);
    expect(p.stores).toHaveLength(1);

    // `redis`: onChange, never a store.
    const redis = { source: 'redis' };
    Y.applyUpdate(doc, typing('c', doc), redis);
    await changeWith(p, redis);
    await sleep(300);
    expect(p.stores).toHaveLength(1);

    // `local` without skipStoreHooks: onChange and a store.
    const local = { source: 'local', context: {} };
    Y.applyUpdate(doc, typing('d', doc), local);
    await changeWith(p, local);
    await waitFor(() => p.stores.length === 2, 2_000, 'store after a local write');
    expect(p.stores[1]!.origin).toBe(local);
  });

  it('H2: onChange is not awaited: the store is scheduled while onChange is still pending', async () => {
    // So an onChange hook that rejects is an unhandled rejection: the fan-out's must never reject.
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    const p = probe({
      async onChange() {
        await pending;
      },
    });
    const url = await start([p]);
    const c = await open(url, 'contract-h2');
    c.type('a');
    await waitFor(() => p.stores.length === 1, 2_000, 'store while onChange is pending');
    release();
  });

  it('H3: an update applied with any origin is relayed to connected clients', async () => {
    const url = await start([probe()]);
    const name = 'contract-h3';
    const c = await open(url, name);
    const doc = liveDocument(name);
    const origins = [
      { source: 'local', skipStoreHooks: true, context: { fanout: true } },
      { source: 'local' },
      { source: 'redis' },
      'some-other-origin',
    ];
    let expected = '';
    for (const [i, origin] of origins.entries()) {
      const ch = String.fromCharCode(0x61 + i);
      Y.applyUpdate(doc, typing(ch, doc), origin);
      expected = ch + expected;
      await c.waitText(expected, 2_000);
    }
  });

  it('H4: changes made in onLoadDocument do not reach onChange; changes in afterLoadDocument do', async () => {
    const LOAD = { source: 'local', context: { phase: 'load' } };
    const AFTER = { source: 'local', context: { phase: 'after' } };
    const p = probe({
      async onLoadDocument({ document }) {
        Y.applyUpdate(document, typing('L'), LOAD);
      },
      async afterLoadDocument({ document }) {
        Y.applyUpdate(document, typing('A', document), AFTER);
      },
    });
    const url = await start([p]);
    const c = await open(url, 'contract-h4');
    expect(c.text()).toBe('AL');
    expect(p.changes.some((x) => x.origin === LOAD)).toBe(false);
    expect(p.changes.some((x) => x.origin === AFTER)).toBe(true);
  });

  it('H5: a client is attached only after afterLoadDocument has finished', async () => {
    let finishedAt = 0;
    const p = probe({
      async afterLoadDocument({ document }) {
        await sleep(400);
        Y.applyUpdate(document, typing('late'), { source: 'local' });
        finishedAt = Date.now();
      },
    });
    const url = await start([p]);
    const c = await open(url, 'contract-h5');
    // The first sync already carries what afterLoadDocument applied (no later update needed).
    expect(finishedAt).toBeGreaterThan(0);
    expect(c.text()).toBe('late');
  });

  it('H6/H7: awareness with a `redis` origin reaches clients, and onAwarenessUpdate sees that origin', async () => {
    const p = probe();
    const url = await start([p]);
    const name = 'contract-h6';
    const c = await open(url, name);
    const doc = liveDocument(name);

    const remote = new awarenessProtocol.Awareness(new Y.Doc());
    remote.setLocalState({ user: { id: 'remote-user' } });
    const update = awarenessProtocol.encodeAwarenessUpdate(remote, [remote.clientID]);
    const origin = { source: 'redis' };
    awarenessProtocol.applyAwarenessUpdate(doc.awareness, update, origin);

    await c.waitPresence((m) => m.get(remote.clientID) != null, 'remote presence', 2_000);
    expect(p.awareness.some((a) => a.origin === origin)).toBe(true);

    // Removal from another instance is relayed too.
    awarenessProtocol.removeAwarenessStates(remote, [remote.clientID], 'test');
    const removal = awarenessProtocol.encodeAwarenessUpdate(remote, [remote.clientID]);
    awarenessProtocol.applyAwarenessUpdate(doc.awareness, removal, origin);
    await c.waitPresence((m) => m.get(remote.clientID) === null, 'remote removal', 2_000);
  });

  it('H8: instance.storeDocumentHooks is public and debounced per document', async () => {
    const p = probe();
    const url = await start([p], { debounce: 100 });
    const name = 'contract-h8';
    await open(url, name);
    const doc = liveDocument(name);
    const hocuspocus = server!.hocuspocus;
    expect(typeof hocuspocus.storeDocumentHooks).toBe('function');
    const payload = {
      instance: hocuspocus,
      clientsCount: doc.getConnectionsCount(),
      document: doc,
      lastContext: {},
      lastTransactionOrigin: { source: 'local' },
      documentName: name,
      requestHeaders: new Headers(),
      requestParameters: new URLSearchParams(),
      socketId: '',
    };
    void hocuspocus.storeDocumentHooks(doc, payload);
    void hocuspocus.storeDocumentHooks(doc, payload);
    await waitFor(() => p.stores.length >= 1, 2_000, 'debounced store');
    await sleep(300);
    expect(p.stores).toHaveLength(1);
  });

  it('H9: beforeBroadcastStateless is called without being awaited (its rejection would be unhandled)', async () => {
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    let hookSettled = false;
    const p = probe({
      async beforeBroadcastStateless() {
        await pending;
        hookSettled = true;
      },
    });
    const url = await start([p]);
    const name = 'contract-h9';
    const c = await open(url, name);
    const result = liveDocument(name).broadcastStateless(
      JSON.stringify({ type: 'probe' }),
    ) as unknown;
    // Synchronous, and the payload goes out while the hook is still pending: nothing awaits it,
    // so a hook that rejects produces an unhandled rejection. The fan-out must never implement it.
    expect(result).toBeUndefined();
    await waitFor(() => c.stateless.length > 0 || hookSettled, 2_000, 'stateless delivery');
    expect(hookSettled).toBe(false);
    release();
  });

  it('H9 (static): the fan-out modules do not implement beforeBroadcastStateless', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fanout');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/beforeBroadcastStateless/);
    }
  });

  it('H10: hooks run in priority order (descending), ties in registration order', async () => {
    const order: string[] = [];
    const named = (extensionName: string, priority?: number): Extension => ({
      extensionName,
      ...(priority !== undefined ? { priority } : {}),
      async onChange() {
        order.push(extensionName);
      },
    });
    const url = await start([
      named('default-0'),
      named('default-a'),
      named('p900', 900),
      named('p1000', 1000),
      named('default-b'),
      named('p500b', 500),
    ]);
    const c = await open(url, 'contract-h10');
    c.type('x');
    await waitFor(() => order.length === 6, 2_000, 'all onChange hooks');
    // Without a priority an extension gets the default (100); equal priorities keep their order.
    expect(order).toEqual(['p1000', 'p900', 'p500b', 'default-0', 'default-a', 'default-b']);
  });

  it('H11: instance.documents holds open documents; afterUnloadDocument runs after removal', async () => {
    const p = probe();
    const url = await start([p]);
    const name = 'contract-h11';
    const c = await open(url, name);
    expect(server!.hocuspocus.documents.has(name)).toBe(true);
    await c.disconnect();
    clients.splice(clients.indexOf(c), 1);
    await waitFor(() => p.unloaded.length === 1, 3_000, 'unload');
    expect(p.unloaded[0]).toEqual({ documentName: name, stillOpen: false });
    expect(server!.hocuspocus.documents.has(name)).toBe(false);
  });

  it('H12: Yjs delta, merge and awareness clock semantics', () => {
    // A delta against a state vector carries the whole delete set (deletions don't advance it).
    const a = new Y.Doc();
    contentText(a).insert(0, 'hello');
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const sv = Y.encodeStateVector(b);
    contentText(a).delete(0, 2);
    expect(Y.encodeStateVector(a)).toEqual(sv);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, sv));
    expect(contentText(b).toString()).toBe('llo');

    // Merged updates apply like the separate ones.
    const c = new Y.Doc();
    const parts: Uint8Array[] = [];
    c.on('update', (u: Uint8Array) => parts.push(u));
    contentText(c).insert(0, 'abc');
    contentText(c).insert(3, 'def');
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.mergeUpdates(parts));
    expect(contentText(d).toString()).toBe('abcdef');

    // Re-applying what a document already has changes nothing (no update event).
    let events = 0;
    d.on('update', () => events++);
    Y.applyUpdate(d, Y.mergeUpdates(parts));
    expect(events).toBe(0);

    // Awareness: an entry with an older clock is ignored.
    const src = new awarenessProtocol.Awareness(new Y.Doc());
    const dst = new awarenessProtocol.Awareness(new Y.Doc());
    src.setLocalState({ v: 1 });
    const older = awarenessProtocol.encodeAwarenessUpdate(src, [src.clientID]);
    src.setLocalState({ v: 2 });
    awarenessProtocol.applyAwarenessUpdate(
      dst,
      awarenessProtocol.encodeAwarenessUpdate(src, [src.clientID]),
      'x',
    );
    awarenessProtocol.applyAwarenessUpdate(dst, older, 'x');
    expect(dst.getStates().get(src.clientID)).toEqual({ v: 2 });
  });

  it('version guard: the installed @hocuspocus/server is the verified minor, and the range is pinned', () => {
    const entry = fileURLToPath(import.meta.resolve('@hocuspocus/server'));
    let dir = dirname(entry);
    let version: string | undefined;
    for (let i = 0; i < 5 && !version; i++, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === '@hocuspocus/server') version = pkg.version;
      } catch {
        // not here: look one level up
      }
    }
    expect(version, 're-verify docs/PHASE_5_FANOUT_SPEC_DRAFT.md §7 before upgrading').toMatch(
      VERIFIED_HOCUSPOCUS,
    );
    const own = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(own.dependencies['@hocuspocus/server']).toBe('~4.10.0');
  });
});
