import * as encoding from 'lib0/encoding';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BUILT_IN_TEMPLATES, DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { DocumentStore } from '../../src/persistence/store.js';
import { contentString, sleep, TestClient, waitFor } from '../support/client.js';
import {
  addDocument,
  admin,
  COLLAB_URL,
  fixture,
  newId,
  updateRows,
  type Fixture,
} from '../support/db.js';
import { FakeBackend } from '../support/fake-backend.js';
import { startCollab, type Started } from '../support/harness.js';

/**
 * The content rules and first content of pages (Phase 4 M8), end to end: raw protocol clients that
 * bypass every check the editor makes, against the real collab app, Postgres and Redis.
 */
const backend = new FakeBackend();
let running: Started[] = [];
let clients: TestClient[] = [];
const pool = new pg.Pool({ connectionString: COLLAB_URL, max: 2 });
const store = new DocumentStore(pool);

beforeAll(() => backend.start());
afterAll(async () => {
  await backend.stop();
  await pool.end();
  await admin.end();
});
afterEach(async () => {
  for (const c of clients) await c.disconnect().catch(() => {});
  for (const s of running) await s.stop().catch(() => {});
  clients = [];
  running = [];
  backend.initialContentDown = false;
});

async function start(): Promise<Started> {
  const s = await startCollab(backend);
  running.push(s);
  return s;
}

async function open(
  s: Started,
  f: Fixture,
  documentId = f.documentId,
  userId = f.userId,
): Promise<TestClient> {
  backend.document(f.workspaceId, documentId);
  backend.setAccess(userId, documentId, 'EDIT');
  const c = await TestClient.open(s.url, s.room(f.workspaceId, documentId), backend.token(userId));
  clients.push(c);
  return c;
}

/** An update `fn` makes to a copy of `doc` (what a modified client would send). */
function changeOf(doc: Y.Doc, fn: (d: Y.Doc) => void): Uint8Array {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(d);
  fn(d);
  return Y.encodeStateAsUpdate(d, before);
}

const frag = (d: Y.Doc) => d.getXmlFragment(DOCUMENT_FRAGMENT);

function paragraph(text: string, attrs: Record<string, string> = {}): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  return p;
}

/** A page as an editor stores it, written straight to the database (as if stored long ago). */
async function storePage(documentId: string, build: (d: Y.Doc) => void): Promise<void> {
  const d = new Y.Doc();
  build(d);
  await store.append(documentId, Y.encodeStateAsUpdate(d));
}

function blockNames(d: Y.Doc): string[] {
  return frag(d)
    .toArray()
    .map((n) => (n instanceof Y.XmlElement ? n.nodeName : '#text'));
}

async function storedDoc(documentId: string): Promise<Y.Doc> {
  const d = new Y.Doc();
  for (const u of (await store.load(documentId)).updates) Y.applyUpdate(d, u);
  return d;
}

const ATT = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const ATT_COPY = '0192f3a4-5b6c-7d8e-9f01-0000000000c1';

describe('content rules for incoming updates', () => {
  const hostile: [string, (d: Y.Doc) => void][] = [
    ['a script element', (d) => frag(d).insert(0, [new Y.XmlElement('script')])],
    [
      'an image pointing outside',
      (d) => {
        const img = new Y.XmlElement('image');
        img.setAttribute('src', 'https://evil.example/pixel.png');
        frag(d).insert(0, [img]);
      },
    ],
    [
      'a javascript: link',
      (d) =>
        frag(d).insert(0, [
          (() => {
            const p = new Y.XmlElement('paragraph');
            const t = new Y.XmlText();
            t.insert(0, 'click', { link: { href: 'javascript:alert(document.cookie)' } });
            p.insert(0, [t]);
            return p;
          })(),
        ]),
    ],
    [
      'CSS in an attribute',
      (d) => frag(d).insert(0, [paragraph('x', { style: 'position:fixed;inset:0' })]),
    ],
    ['another shared type', (d) => d.getMap('settings').set('admin', true)],
  ];

  it.each(hostile)(
    'refuses %s: not applied, stored, relayed or acknowledged',
    async (_name, mutate) => {
      const f = await fixture();
      const s = await start();
      const mallory = await open(s, f);
      const bob = await open(s, f);
      mallory.type('before');
      await mallory.waitPersisted();
      await bob.waitText('before');
      const rows = await updateRows(f.documentId);

      const update = changeOf(mallory.doc, mutate);
      mallory.sendUpdate(update);
      expect(await mallory.waitClosed()).toBe('invalid-content');
      await sleep(300);

      const room = s.app.server.hocuspocus.documents.get(s.room(f.workspaceId, f.documentId))!;
      for (const d of [room, bob.doc, await storedDoc(f.documentId)]) {
        const probe = new Y.Doc();
        Y.applyUpdate(probe, Y.encodeStateAsUpdate(d));
        // Nothing of the update arrived: applying it would still change the document.
        const sv = Y.encodeStateVector(probe);
        Y.applyUpdate(probe, update);
        expect(Y.encodeStateVector(probe)).not.toEqual(sv);
      }
      expect(await updateRows(f.documentId)).toBe(rows);
      for (const m of mallory.stateless.filter((x) => x.type === 'persisted')) {
        const snap = Y.decodeSnapshot(Buffer.from(String(m.snapshot), 'base64'));
        expect(Y.snapshotContainsUpdate(snap, update)).toBe(false);
      }
      expect(Object.values(s.app.metrics.invalidUpdates).reduce((a, b) => a + b, 0)).toBe(1);
      // Others carry on.
      bob.type('after ', 0);
      await bob.waitPersisted();
    },
  );

  it('applies a write as it was checked, even if another connection writes while later hooks run', async () => {
    // A later hook that awaits real I/O opens a window between the content check and the apply.
    // Writer A adds a paragraph as client K; writer B claims K's clock was collected and adds an
    // iframe after it. Checked before A's write lands, B's iframe looks like it follows collected
    // content; applied after it, Yjs would put it next to A's paragraph, at the top level.
    const f = await fixture();
    const s = await start();
    const a = await open(s, f);
    const b = await open(s, f);
    await sleep(200); // both connections idle
    const extensions = s.app.server.hocuspocus.configuration.extensions;
    extensions.splice(1, 0, {
      extensionName: 'test-slow-hook',
      beforeHandleMessage: () => sleep(150),
    } as never);
    const K = 424242;
    const write = (structs: (Y.Item | Y.GC)[]) => {
      const e = new Y.UpdateEncoderV1();
      encoding.writeVarUint(e.restEncoder, 1);
      encoding.writeVarUint(e.restEncoder, structs.length);
      e.writeClient(K);
      encoding.writeVarUint(e.restEncoder, structs[0]!.id.clock);
      for (const st of structs) st.write(e, 0);
      encoding.writeVarUint(e.restEncoder, 0);
      return e.toUint8Array();
    };
    const item = (clock: number, origin: Y.ID | null, parent: string | null, name: string) =>
      new Y.Item(
        Y.createID(K, clock),
        null,
        origin,
        null,
        null,
        parent as never,
        null,
        new Y.ContentType(new Y.XmlElement(name)),
      );
    a.sendUpdate(write([item(0, null, DOCUMENT_FRAGMENT, 'paragraph')]));
    await sleep(30);
    b.sendUpdate(write([new Y.GC(Y.createID(K, 0), 1), item(1, Y.createID(K, 0), null, 'iframe')]));
    expect(await b.waitClosed()).toBe('invalid-content');
    await waitFor(() => frag(a.doc).length > 0);
    await a.waitPersisted();
    const stored = await storedDoc(f.documentId);
    expect(frag(stored).toString()).not.toContain('iframe');
    expect(frag(a.doc).toString()).not.toContain('iframe');
  });

  it('refuses it in a sync step 2 too, and refuses messages that are not updates', async () => {
    const f = await fixture();
    const s = await start();
    const a = await open(s, f);
    a.sendSyncStep2(changeOf(a.doc, (d) => frag(d).insert(0, [new Y.XmlElement('iframe')])));
    expect(await a.waitClosed()).toBe('invalid-content');

    const b = await open(s, f);
    b.sendBytes(new Uint8Array([0, 2, 5, 1, 2, 3, 4, 5])); // sync / update / 5 bytes of garbage
    expect(await b.waitClosed()).toBe('invalid-content');
    expect(s.app.metrics.invalidUpdates.malformed).toBe(1);
    expect(await updateRows(f.documentId)).toBe(0);
  });

  it('keeps concurrent and offline edits made with the editor format', async () => {
    const f = await fixture();
    const s = await start();
    const a = await open(s, f);
    const b = await open(s, f);
    a.type('shared');
    await b.waitText('shared');
    // Both offline, editing the same text and adding blocks.
    await a.disconnect();
    await b.disconnect();
    a.doc.transact(() => {
      a.type('A', 0);
      frag(a.doc).insert(1, [paragraph('from A', { textAlign: 'center' })]);
    });
    b.doc.transact(() => {
      b.type('B', b.text().length);
      frag(b.doc).insert(1, [paragraph('from B')]);
      (frag(b.doc).get(0) as Y.XmlElement).setAttribute('textAlign', 'right');
    });
    await Promise.all([a.connect(), b.connect()]);
    await a.waitPersisted();
    await b.waitPersisted();
    await waitFor(() => a.text() === b.text() && a.text() === 'AsharedB', 5_000, 'merged text');
    const stored = await storedDoc(f.documentId);
    expect(contentString(stored)).toBe('AsharedB');
    expect(blockNames(stored)).toEqual(['paragraph', 'paragraph', 'paragraph']);
    expect(Object.keys(s.app.metrics.invalidUpdates)).toEqual([]);
  });
});

describe('first content of pages from templates and copies', () => {
  it('writes a built-in template once, on first open, server-side', async () => {
    const f = await fixture();
    backend.sources.set(f.documentId, [
      {
        documentId: f.documentId,
        type: 'BUILT_IN_TEMPLATE',
        templateKey: 'meeting-notes',
        sourceId: null,
        allowed: true,
        attachments: {},
      },
    ]);
    const s = await start();
    const a = await open(s, f);
    const expected = BUILT_IN_TEMPLATES.find(
      (t) => t.key === 'meeting-notes',
    )!.content.content!.map((n) => n.type);
    expect(blockNames(a.doc)).toEqual(expected);
    expect(await updateRows(f.documentId)).toBe(1);
    expect(s.app.metrics.initialized).toBe(1);
    await a.disconnect();

    // Opened again later (another server, nothing in memory): stored state, no second copy.
    const calls = backend.initialContentCalls.length;
    const s2 = await start();
    const b = await open(s2, f);
    expect(blockNames(b.doc)).toEqual(expected);
    expect(await updateRows(f.documentId)).toBe(1);
    expect(backend.initialContentCalls.length).toBe(calls);
  });

  it('copies a page: cleaned with the content rules, with its files remapped to the copies', async () => {
    const f = await fixture();
    const copy = await addDocument(f.workspaceId, f.userId);
    // The source, stored before M8 with things editors never write.
    await storePage(f.documentId, (d) => {
      const img = new Y.XmlElement('image');
      img.setAttribute('attachmentId', ATT);
      img.setAttribute('width', 50 as never);
      img.setAttribute('onerror', 'alert(1)');
      const other = new Y.XmlElement('fileAttachment');
      other.setAttribute('attachmentId', '0192f3a4-5b6c-7d8e-9f01-99999999999f'); // not copied
      const p = new Y.XmlElement('paragraph');
      const t = new Y.XmlText();
      t.insert(0, 'kept ', { bold: {} });
      t.insert(5, 'link', { link: { href: 'javascript:alert(1)' } });
      p.insert(0, [t]);
      frag(d).insert(0, [
        paragraph('Title text', { textAlign: 'center' }),
        img,
        new Y.XmlElement('script'),
        other,
        p,
      ]);
      d.getMap('junk').set('x', 1);
    });
    backend.sources.set(copy, [
      {
        documentId: copy,
        type: 'DUPLICATE',
        templateKey: null,
        sourceId: f.documentId,
        allowed: true,
        attachments: { [ATT]: ATT_COPY },
      },
    ]);
    const s = await start();
    const c = await open(s, f, copy);
    expect(blockNames(c.doc)).toEqual(['paragraph', 'image', 'fileAttachment', 'paragraph']);
    const [title, img, file, last] = frag(c.doc).toArray() as Y.XmlElement[];
    expect(title!.getAttribute('textAlign')).toBe('center');
    expect(img!.getAttributes()).toEqual({
      attachmentId: ATT_COPY,
      width: 50,
      alt: '',
      align: 'center',
    });
    expect(file!.getAttribute('attachmentId')).toBeUndefined(); // no copy: cleared, never the original
    const delta = (last!.get(0) as Y.XmlText).toDelta() as {
      insert: string;
      attributes?: object;
    }[];
    expect(delta).toEqual([{ insert: 'kept ', attributes: { bold: {} } }, { insert: 'link' }]);
    expect(c.doc.share.has('junk')).toBe(false);
    // The source is untouched.
    expect(blockNames(await storedDoc(f.documentId))).toContain('script');
  });

  it('follows never-opened sources back to content, and starts empty when copying is not allowed', async () => {
    const f = await fixture();
    const middle = await addDocument(f.workspaceId, f.userId);
    const last = await addDocument(f.workspaceId, f.userId);
    const denied = await addDocument(f.workspaceId, f.userId);
    await storePage(f.documentId, (d) => frag(d).insert(0, [paragraph('origin')]));
    backend.sources.set(last, [
      {
        documentId: last,
        type: 'DUPLICATE',
        templateKey: null,
        sourceId: middle,
        allowed: true,
        attachments: {},
      },
      {
        documentId: middle,
        type: 'TEMPLATE',
        templateKey: null,
        sourceId: f.documentId,
        allowed: true,
        attachments: {},
      },
    ]);
    backend.sources.set(denied, [
      {
        documentId: denied,
        type: 'DUPLICATE',
        templateKey: null,
        sourceId: f.documentId,
        allowed: false,
        attachments: {},
      },
    ]);
    const s = await start();
    const a = await open(s, f, last);
    expect(contentString(a.doc) || (frag(a.doc).get(0) as Y.XmlElement).toString()).toContain(
      'origin',
    );
    expect(await updateRows(middle)).toBe(0); // the middle page itself is not written
    const b = await open(s, f, denied);
    expect(blockNames(b.doc)).toEqual([]);
    expect(await updateRows(denied)).toBe(0);
  });

  it('initialises a page once when two servers open it at the same time', async () => {
    const f = await fixture();
    backend.sources.set(f.documentId, [
      {
        documentId: f.documentId,
        type: 'BUILT_IN_TEMPLATE',
        templateKey: 'weekly-plan',
        sourceId: null,
        allowed: true,
        attachments: {},
      },
    ]);
    const [s1, s2] = await Promise.all([start(), start()]);
    const [a, b] = await Promise.all([open(s1, f), open(s2, f)]);
    expect(await updateRows(f.documentId)).toBe(1);
    expect(s1.app.metrics.initialized + s2.app.metrics.initialized).toBe(1);
    expect(Y.encodeStateVector(a.doc)).toEqual(Y.encodeStateVector(b.doc));
    expect(frag(a.doc).length).toBe(
      BUILT_IN_TEMPLATES.find((t) => t.key === 'weekly-plan')!.content.content!.length,
    );
  });

  it('refuses the connection while the backend cannot say, instead of starting the page empty', async () => {
    const f = await fixture();
    backend.sources.set(f.documentId, [
      {
        documentId: f.documentId,
        type: 'BUILT_IN_TEMPLATE',
        templateKey: 'project-brief',
        sourceId: null,
        allowed: true,
        attachments: {},
      },
    ]);
    backend.initialContentDown = true;
    const s = await start();
    const a = await open(s, f);
    expect(a.deniedReason ?? a.closeReason).toBe('unavailable');
    expect(await updateRows(f.documentId)).toBe(0);
    backend.initialContentDown = false;
    const b = await open(s, f);
    expect(b.authenticated).toBe(true);
    expect(frag(b.doc).length).toBeGreaterThan(0);
  });

  it('asks only for pages the opener may open', async () => {
    const f = await fixture();
    const s = await start();
    const outsider = newId();
    backend.document(f.workspaceId, f.documentId);
    const c = await TestClient.open(
      s.url,
      s.room(f.workspaceId, f.documentId),
      backend.token(outsider),
    );
    clients.push(c);
    expect(c.authenticated).toBe(false);
    expect(backend.initialContentCalls.filter((x) => x.userId === outsider)).toEqual([]);
  });
});

describe('pages stored before M8', () => {
  it('serves them unchanged, keeps one backup, and lets editors remove what does not fit', async () => {
    const f = await fixture();
    await storePage(f.documentId, (d) => {
      frag(d).insert(0, [paragraph('keep'), new Y.XmlElement('marquee')]);
      d.getText('notes').insert(0, 'old notes');
    });
    const s = await start();
    const a = await open(s, f);
    expect(blockNames(a.doc)).toEqual(['paragraph', 'marquee']); // not rewritten
    expect(a.doc.getText('notes').toString()).toBe('old notes');
    const backups = await admin.query<{ problems: Record<string, number>; state: Buffer }>(
      'SELECT problems, state FROM document_content_backups WHERE document_id = $1',
      [f.documentId],
    );
    expect(backups.rows).toHaveLength(1);
    expect(backups.rows[0]!.problems).toEqual({ 'unexpected-root': 1, 'unknown-node': 1 });
    const restored = new Y.Doc();
    Y.applyUpdate(restored, new Uint8Array(backups.rows[0]!.state));
    expect(blockNames(restored)).toEqual(['paragraph', 'marquee']);
    expect(s.app.metrics.nonConformingLoads).toBe(1);

    // An editor drops what it can't display: a deletion, accepted.
    frag(a.doc).delete(1, 1);
    await a.waitPersisted();
    expect(blockNames(await storedDoc(f.documentId))).toEqual(['paragraph']);
    await a.disconnect();

    // Reloaded elsewhere: still one backup, the first one.
    const s2 = await start();
    await open(s2, f);
    const again = await admin.query(
      'SELECT count(*)::int AS n FROM document_content_backups WHERE document_id = $1',
      [f.documentId],
    );
    expect(again.rows[0].n).toBe(1);
  });

  it('takes no backup of pages that fit the rules', async () => {
    const f = await fixture();
    await storePage(f.documentId, (d) =>
      frag(d).insert(0, [paragraph('fine', { textAlign: 'left' })]),
    );
    const s = await start();
    await open(s, f);
    const r = await admin.query(
      'SELECT count(*)::int AS n FROM document_content_backups WHERE document_id = $1',
      [f.documentId],
    );
    expect(r.rows[0].n).toBe(0);
    expect(s.app.metrics.nonConformingLoads).toBe(0);
  });
});
