import { updateYFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  documentContentModel,
  DOCUMENT_FRAGMENT,
  MAX_NESTING_DEPTH,
} from '@syncspace/shared/editor';
import { checkStoredState, problemCount } from '../src/content/check-stored.js';
import { validateUpdate } from '../src/content/validate-update.js';
import { documentUpdateOf } from '../src/extensions/wire.js';

const model = documentContentModel();
const schema = model.schema;

interface JSONContent {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JSONContent[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}
const ID = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';

/** A client writing exactly as the editor does (y-tiptap's ProseMirror → Yjs reconciliation). */
class HonestClient {
  readonly doc = new Y.Doc();
  private readonly meta = { mapping: new Map(), isOMark: new Map() };
  private captured: Uint8Array[] = [];

  constructor() {
    this.doc.on('update', (u: Uint8Array) => this.captured.push(u));
  }

  /** Makes the page equal `json`; returns the update it sends. */
  write(json: JSONContent): Uint8Array {
    this.captured = [];
    const node = schema.nodeFromJSON(json);
    node.check();
    this.doc.transact(() =>
      updateYFragment(
        this.doc,
        this.doc.getXmlFragment(DOCUMENT_FRAGMENT),
        node,
        this.meta as never,
      ),
    );
    return Y.mergeUpdates(this.captured);
  }

  receive(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, 'remote');
  }
}

/** The server's copy: an update is applied only if it passes. */
class Server {
  readonly doc = new Y.Doc();

  offer(update: Uint8Array) {
    const v = validateUpdate(this.doc, update, model);
    if (v.ok) Y.applyUpdate(this.doc, update);
    return v;
  }

  syncTo(c: { doc: Y.Doc }): void {
    Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(c.doc)), 'remote');
  }

  /** Updates the server would send another client when `fn` changes a synced client copy. */
  raw(fn: (doc: Y.Doc) => void): Uint8Array {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(this.doc));
    const before = Y.encodeStateVector(d);
    fn(d);
    return Y.encodeStateAsUpdate(d, before);
  }
}

const p = (text: string, attrs?: Record<string, unknown>): JSONContent => ({
  type: 'paragraph',
  ...(attrs ? { attrs } : {}),
  ...(text ? { content: [{ type: 'text', text }] } : {}),
});
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });
const frag = (d: Y.Doc) => d.getXmlFragment(DOCUMENT_FRAGMENT);

const RICH = doc(
  {
    type: 'heading',
    attrs: { level: 2, textAlign: 'center' },
    content: [{ type: 'text', text: 'Title' }],
  },
  {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'bold ', marks: [{ type: 'bold' }, { type: 'italic' }] },
      {
        type: 'text',
        text: 'link',
        marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }],
      },
      {
        type: 'text',
        text: ' color',
        marks: [{ type: 'textStyle', attrs: { textColor: 'blue' } }],
      },
      { type: 'hardBreak' },
      {
        type: 'text',
        text: 'mark',
        marks: [{ type: 'highlight', attrs: { color: 'yellow' } }, { type: 'strike' }],
      },
    ],
  },
  {
    type: 'orderedList',
    attrs: { start: 3, type: 'a' },
    content: [
      {
        type: 'listItem',
        content: [
          p('one'),
          { type: 'bulletList', content: [{ type: 'listItem', content: [p('two')] }] },
        ],
      },
    ],
  },
  {
    type: 'taskList',
    content: [{ type: 'taskItem', attrs: { checked: true }, content: [p('done')] }],
  },
  { type: 'blockquote', content: [p('quote')] },
  {
    type: 'codeBlock',
    attrs: { language: 'ts' },
    content: [{ type: 'text', text: 'const a = 1;' }],
  },
  { type: 'horizontalRule' },
  { type: 'image', attrs: { attachmentId: ID, alt: 'chart', width: 50, align: 'left' } },
  { type: 'fileAttachment', attrs: { attachmentId: ID } },
);

describe('validateUpdate: honest editors', () => {
  it('accepts every node, mark and attribute the editor writes, and later edits of them', () => {
    const server = new Server();
    const c = new HonestClient();
    expect(server.offer(c.write(RICH))).toEqual({ ok: true });
    const edited = structuredClone(RICH);
    edited.content![0]!.attrs = { level: 3, textAlign: 'right' };
    edited.content![1]!.content![0]!.marks = [{ type: 'underline' }];
    edited.content![2]!.attrs = { start: 1, type: null };
    edited.content![3]!.content![0]!.attrs = { checked: false };
    edited.content![7]!.attrs = { attachmentId: ID, alt: '', width: 100, align: 'center' };
    edited.content!.push(p('new', { textAlign: 'justify' }));
    expect(server.offer(c.write(edited))).toEqual({ ok: true });
    // Deleting most of it.
    expect(server.offer(c.write(doc(p('only'))))).toEqual({ ok: true });
    expect(server.doc.getXmlFragment(DOCUMENT_FRAGMENT).toJSON()).toContain('only');
  });

  it('accepts concurrent edits made from the same state, in either order', () => {
    for (const order of [0, 1]) {
      const server = new Server();
      const a = new HonestClient();
      const b = new HonestClient();
      expect(server.offer(a.write(doc(p('shared'), p('second'))))).toEqual({ ok: true });
      server.syncTo(b);
      const fromA = a.write(doc(p('shared by A'), { type: 'blockquote', content: [p('second')] }));
      const fromB = b.write(
        doc(p('shared'), p('second', { textAlign: 'center' }), { type: 'horizontalRule' }),
      );
      const [first, second] = order === 0 ? [fromA, fromB] : [fromB, fromA];
      expect(server.offer(first)).toEqual({ ok: true });
      expect(server.offer(second)).toEqual({ ok: true });
    }
  });

  it('accepts a long offline session sent as one merged update', () => {
    const server = new Server();
    const c = new HonestClient();
    expect(server.offer(c.write(doc(p('start'))))).toEqual({ ok: true });
    const offline: Uint8Array[] = [];
    let text = 'start';
    for (let i = 0; i < 30; i++) {
      text += ` ${i}`;
      offline.push(
        c.write(
          doc(p(text), {
            type: 'bulletList',
            content: [{ type: 'listItem', content: [p(`item ${i}`)] }],
          }),
        ),
      );
    }
    expect(server.offer(Y.mergeUpdates(offline))).toEqual({ ok: true });
  });

  it('accepts attribute changes whose key Yjs takes from the previous value', () => {
    const server = new Server();
    const c = new HonestClient();
    server.offer(c.write(doc(p('x', { textAlign: 'left' }))));
    for (const align of ['center', 'right', null, 'justify'])
      expect(server.offer(c.write(doc(p('x', { textAlign: align }))))).toEqual({ ok: true });
  });

  it('accepts what a client builds from a sync step 2 and an update message alike', () => {
    const c = new HonestClient();
    c.write(RICH);
    const enc = encoding.createEncoder();
    encoding.writeVarString(enc, 'ws:a:doc:b');
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep2(enc, c.doc);
    const update = documentUpdateOf(encoding.toUint8Array(enc))!;
    expect(validateUpdate(new Y.Doc(), update, model)).toEqual({ ok: true });
  });
});

describe('validateUpdate: many editors at once', () => {
  /** Deterministic PRNG (mulberry32), so a failure can be replayed. */
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const BASE = doc(
    p('intro'),
    {
      type: 'bulletList',
      content: [
        { type: 'listItem', content: [p('one')] },
        { type: 'listItem', content: [p('two')] },
      ],
    },
    {
      type: 'taskList',
      content: [
        { type: 'taskItem', attrs: { checked: false }, content: [p('task')] },
        { type: 'taskItem', attrs: { checked: true }, content: [p('done')] },
      ],
    },
    {
      type: 'orderedList',
      attrs: { start: 1, type: '1' },
      content: [{ type: 'listItem', content: [p('first')] }],
    },
  );

  /** One random edit an editor could make, on a copy of the page. */
  function edit(json: JSONContent, rand: () => number, who: number): JSONContent {
    const page = structuredClone(json);
    const blocks = (page.content ??= []);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
    const lists = blocks.filter((b) => b.content && /List$/.test(b.type));
    const op = Math.floor(rand() * 8);
    if (op === 0 || blocks.length === 0) {
      blocks.splice(Math.floor(rand() * (blocks.length + 1)), 0, p(`new ${who}`));
    } else if (op === 1 && blocks.length > 1) {
      blocks.splice(Math.floor(rand() * blocks.length), 1); // delete a whole block (lists too)
    } else if (op === 2 && lists.length) {
      const list = pick(lists);
      const itemType = list.type === 'taskList' ? 'taskItem' : 'listItem';
      list.content!.splice(Math.floor(rand() * (list.content!.length + 1)), 0, {
        type: itemType,
        ...(itemType === 'taskItem' ? { attrs: { checked: false } } : {}),
        content: [p(`item ${who}`)],
      });
    } else if (op === 3 && lists.length) {
      const list = pick(lists);
      if (list.content!.length > 1)
        list.content!.splice(Math.floor(rand() * list.content!.length), 1);
    } else if (op === 4) {
      const task = blocks.find((b) => b.type === 'taskList');
      if (task?.content?.length) {
        const item = pick(task.content);
        item.attrs = { ...item.attrs, checked: !item.attrs?.checked };
      }
    } else {
      // Type into a paragraph, top level or inside a list item.
      const paras: JSONContent[] = [];
      const walk = (n: JSONContent) => {
        if (n.type === 'paragraph') paras.push(n);
        n.content?.forEach(walk);
      };
      walk(page);
      if (paras.length) {
        const para = pick(paras);
        const text = para.content?.map((t) => t.text ?? '').join('') ?? '';
        const at = Math.floor(rand() * (text.length + 1));
        const next = text.slice(0, at) + String.fromCharCode(97 + who) + text.slice(at);
        para.content = [
          op === 7
            ? { type: 'text', text: next, marks: [{ type: 'bold' }] }
            : { type: 'text', text: next },
        ];
      }
    }
    return page;
  }

  /**
   * The client's page as its editor shows it. Two editors removing a list's last items at once
   * leave an empty list, which the schema has no place for: the editor drops it, as here.
   */
  const jsonOf = (c: HonestClient) => {
    const json = yXmlFragmentToProsemirrorJSON(frag(c.doc)) as JSONContent;
    json.content = (json.content ?? []).filter((b) => !/List$/.test(b.type) || b.content?.length);
    return json;
  };

  it('accepts every update from many editors editing lists and text concurrently, online and offline, in any order', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const rand = rng(seed);
      const server = new Server();
      const clients = Array.from({ length: 8 }, () => new HonestClient());
      expect(server.offer(clients[0]!.write(BASE))).toEqual({ ok: true });
      for (const c of clients) server.syncTo(c);
      /** Updates each client made that the server hasn't seen yet. */
      const outbox: Uint8Array[][] = clients.map(() => []);
      const offline = new Set<number>();
      const deliver = (i: number) => {
        const queue = outbox[i]!;
        if (!queue.length) return;
        outbox[i] = [];
        // Offline work arrives merged into one update; online work one message at a time,
        // sometimes twice (a resend after a reconnect).
        const updates = queue.length > 1 && rand() < 0.5 ? [Y.mergeUpdates(queue)] : queue;
        for (const u of updates) {
          const v = server.offer(u);
          expect(v, `seed ${seed}`).toEqual({ ok: true });
          if (rand() < 0.2) expect(server.offer(u)).toEqual({ ok: true });
        }
      };
      for (let round = 0; round < 60; round++) {
        const i = Math.floor(rand() * clients.length);
        const c = clients[i]!;
        outbox[i]!.push(c.write(edit(jsonOf(c), rand, i)));
        if (rand() < 0.1) {
          if (offline.has(i)) offline.delete(i);
          else offline.add(i);
        }
        // Some clients deliver, in random order; online ones catch up with the server.
        for (const j of [...clients.keys()].sort(() => rand() - 0.5)) {
          if (offline.has(j) || rand() < 0.4) continue;
          deliver(j);
          server.syncTo(clients[j]!);
        }
      }
      offline.clear();
      for (const j of clients.keys()) deliver(j);
      for (const c of clients) server.syncTo(c);
      const final = frag(server.doc).toString();
      for (const c of clients) expect(frag(c.doc).toString()).toBe(final);
      // What they converged on still fits the rules.
      expect(checkStoredState([Y.encodeStateAsUpdate(server.doc)], model)).toEqual({});
    }
  });

  it('accepts text typed into a block another editor deleted at the same time, in either order', () => {
    for (const order of [0, 1]) {
      const server = new Server();
      const a = new HonestClient();
      const b = new HonestClient();
      expect(
        server.offer(
          a.write(
            doc(p('keep'), {
              type: 'bulletList',
              content: [{ type: 'listItem', content: [p('gone')] }],
            }),
          ),
        ),
      ).toEqual({ ok: true });
      server.syncTo(b);
      const del = a.write(doc(p('keep')));
      const typed = b.write(
        doc(p('keep'), {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [p('gone, edited')] },
            { type: 'listItem', content: [p('added')] },
          ],
        }),
      );
      const [first, second] = order === 0 ? [del, typed] : [typed, del];
      expect(server.offer(first)).toEqual({ ok: true });
      expect(server.offer(second)).toEqual({ ok: true });
      expect(frag(server.doc).toString()).toBe('<paragraph>keep</paragraph>');
    }
  });
});

describe('validateUpdate: refuses what an editor never writes', () => {
  const base = () => {
    const server = new Server();
    server.offer(
      new HonestClient().write(
        doc(p('hello'), { type: 'codeBlock', content: [{ type: 'text', text: 'x' }] }),
      ),
    );
    return server;
  };
  const firstText = (d: Y.Doc) => (frag(d).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  const element = (
    name: string,
    attrs: Record<string, unknown> = {},
    children: (Y.XmlElement | Y.XmlText)[] = [],
  ) => {
    const el = new Y.XmlElement(name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string);
    el.insert(0, children);
    return el;
  };
  const textOf = (s: string, attrs?: Record<string, unknown>) => {
    const t = new Y.XmlText();
    t.insert(0, s, attrs);
    return t;
  };

  const cases: [string, string, (d: Y.Doc) => void][] = [
    ['another root (map)', 'unexpected-root', (d) => d.getMap('evil').set('x', 1)],
    ['another root (text)', 'unexpected-root', (d) => d.getText('notes').insert(0, 'x')],
    [
      'an unknown node',
      'unknown-node',
      (d) => frag(d).insert(0, [element('script', {}, [textOf('alert(1)')])]),
    ],
    [
      'an iframe node',
      'unknown-node',
      (d) => frag(d).insert(0, [element('iframe', { src: 'https://evil.example' })]),
    ],
    [
      'a misplaced node',
      'misplaced-node',
      (d) => frag(d).insert(0, [element('listItem', {}, [element('paragraph')])]),
    ],
    ['text at the top level', 'unexpected-type', (d) => frag(d).insert(0, [textOf('loose')])],
    [
      'text inside a list',
      'misplaced-text',
      (d) => frag(d).insert(0, [element('bulletList', {}, [textOf('x') as never])]),
    ],
    [
      'an image with a src',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('image', { src: 'https://evil.example/x.png' })]),
    ],
    [
      'an image with onerror',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('image', { onerror: 'alert(1)' })]),
    ],
    [
      'an image with style',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('image', { style: 'position:fixed' })]),
    ],
    [
      'an image with a URL for an id',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('image', { attachmentId: 'https://evil.example' })]),
    ],
    [
      'an image with an odd width',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('image', { attachmentId: ID, width: 37 })]),
    ],
    [
      'a file with an href',
      'invalid-attribute',
      (d) =>
        frag(d).insert(0, [
          element('fileAttachment', { attachmentId: ID, href: 'https://evil.example' }),
        ]),
    ],
    [
      'a paragraph with a class',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('paragraph', { class: 'fixed inset-0' })]),
    ],
    [
      'CSS in an alignment',
      'invalid-attribute',
      (d) => (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', 'left;background:url(x)'),
    ],
    [
      'a heading level 7',
      'invalid-attribute',
      (d) => frag(d).insert(0, [element('heading', { level: 7 })]),
    ],
    [
      'a code language with markup',
      'invalid-attribute',
      (d) =>
        frag(d).insert(0, [element('codeBlock', { language: '"><img src=x onerror=alert(1)>' })]),
    ],
    [
      'a shared type as an attribute',
      'invalid-attribute',
      (d) => (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', new Y.Map() as never),
    ],
    [
      'binary as an attribute',
      'invalid-attribute',
      (d) =>
        (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', new Uint8Array([1]) as never),
    ],
    [
      'a sub-document as an attribute',
      'invalid-attribute',
      (d) => (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', new Y.Doc() as never),
    ],
    [
      'a javascript: link',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { link: { href: 'javascript:alert(1)' } }),
    ],
    [
      'a data: link',
      'invalid-mark',
      (d) =>
        firstText(d).insert(0, 'x', { link: { href: 'data:text/html,<script>alert(1)</script>' } }),
    ],
    [
      'a link with a target',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { link: { href: 'https://e.com', target: '_self' } }),
    ],
    [
      'a hashed link key with a bad href',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { 'link--AAAAAAAA': { href: 'javascript:x' } }),
    ],
    ['an unknown mark', 'unknown-mark', (d) => firstText(d).insert(0, 'x', { script: {} })],
    [
      'a style mark',
      'unknown-mark',
      (d) => firstText(d).insert(0, 'x', { style: { css: 'position:fixed' } }),
    ],
    [
      'CSS as a colour',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { textStyle: { textColor: 'red;position:fixed' } }),
    ],
    [
      'a highlight with a URL',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { highlight: { color: 'url(https://t.example)' } }),
    ],
    [
      'a mark value that is not an object',
      'invalid-mark',
      (d) => firstText(d).insert(0, 'x', { bold: 'yes' }),
    ],
    [
      'formatting an existing run',
      'invalid-mark',
      (d) => firstText(d).format(0, 2, { link: { href: 'vbscript:x' } }),
    ],
    [
      'marks inside a code block',
      'invalid-mark',
      (d) => ((frag(d).get(1) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, { bold: {} }),
    ],
    [
      'an embed in text',
      'unsupported-content',
      (d) => firstText(d).insertEmbed(0, { image: 'https://evil.example' }),
    ],
    [
      'a shared type embedded in text',
      'unsupported-content',
      (d) => firstText(d).insertEmbed(0, new Y.Map() as never),
    ],
    [
      'attributes on a text run',
      'unsupported-content',
      (d) => firstText(d).setAttribute('style', 'x'),
    ],
    ['an XmlHook', 'unexpected-type', (d) => frag(d).insert(0, [new Y.XmlHook('hook') as never])],
    [
      'a nested fragment',
      'unexpected-type',
      (d) => frag(d).insert(0, [new Y.XmlFragment() as never]),
    ],
  ];

  it.each(cases)('%s', (_name, reason, mutate) => {
    const server = base();
    const before = Y.encodeStateAsUpdate(server.doc);
    const verdict = server.offer(server.raw(mutate));
    expect(verdict).toEqual({ ok: false, reason });
    // Not applied.
    expect(Y.encodeStateAsUpdate(server.doc)).toEqual(before);
  });

  it('refuses a bad value even when Yjs takes the attribute name from the previous value', () => {
    const server = base();
    expect(
      server.offer(
        server.raw((d) => (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', 'center')),
      ),
    ).toEqual({ ok: true });
    // Encoded without parent or key: both come from the left neighbour (the previous value).
    expect(
      server.offer(
        server.raw((d) => (frag(d).get(0) as Y.XmlElement).setAttribute('textAlign', 'evil')),
      ),
    ).toEqual({
      ok: false,
      reason: 'invalid-attribute',
    });
  });

  it('refuses nesting past the limit', () => {
    const server = base();
    let node = element('paragraph');
    for (let i = 0; i < MAX_NESTING_DEPTH + 2; i++) node = element('blockquote', {}, [node]);
    expect(server.offer(server.raw((d) => frag(d).insert(0, [node])))).toEqual({
      ok: false,
      reason: 'too-deep',
    });
  });

  it("holds a client's edits that arrive before the edits they build on, and refuses other references to what the server lacks", () => {
    const server = base();
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(server.doc));
    const sv0 = Y.encodeStateVector(d);
    frag(d).insert(0, [element('paragraph')]);
    const sv1 = Y.encodeStateVector(d);
    (frag(d).get(0) as Y.XmlElement).insert(0, [textOf('typed while reconnecting')]);
    const before = frag(server.doc).toString();
    // The same client's later edit arrives first (a reconnect: its sync reply is still on the way):
    // Yjs holds it, nothing is applied.
    expect(server.offer(Y.encodeStateAsUpdate(d, sv1))).toEqual({ ok: true, held: true });
    expect(frag(server.doc).toString()).toBe(before);
    // Another client can't build on what the server doesn't have.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(d));
    const svo = Y.encodeStateVector(other);
    ((frag(other).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'x');
    expect(server.offer(Y.encodeStateAsUpdate(other, svo))).toEqual({
      ok: false,
      reason: 'unknown-parent',
    });
    // The sync reply covers everything held: the content lands once, as checked.
    expect(server.offer(Y.encodeStateAsUpdate(d, sv0))).toEqual({ ok: true });
    expect(server.doc.store.pendingStructs).toBeNull();
    expect(frag(server.doc).toString()).toBe(frag(d).toString());
  });

  it('refuses bytes that are not an update', () => {
    expect(validateUpdate(new Y.Doc(), new Uint8Array([1, 2, 3, 200, 200]), model)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('refuses an empty deletion range, which Yjs would apply only half of (fuzz finding, M2c)', () => {
    // A valid paragraph, then a delete set with one range of length 0 for an unknown client.
    const d = new Y.Doc();
    d.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const valid = Y.encodeStateAsUpdate(d);
    const withoutDs = valid.subarray(0, valid.length - 1); // the last byte is an empty delete set
    expect(valid[valid.length - 1]).toBe(0);
    const e = encoding.createEncoder();
    encoding.writeUint8Array(e, withoutDs);
    encoding.writeVarUint(e, 1); // one client in the delete set
    encoding.writeVarUint(e, 4242); // client
    encoding.writeVarUint(e, 1); // one range
    encoding.writeVarUint(e, 0); // clock
    encoding.writeVarUint(e, 0); // length 0
    const crafted = encoding.toUint8Array(e);
    const server = new Y.Doc();
    expect(() => Y.applyUpdate(new Y.Doc(), crafted)).toThrow(); // what it would do
    expect(validateUpdate(server, crafted, model)).toEqual({ ok: false, reason: 'malformed' });
    // A range of length 1 for the same unknown client is an ordinary pending deletion.
    const ok = encoding.createEncoder();
    encoding.writeUint8Array(ok, withoutDs);
    for (const n of [1, 4242, 1, 0, 1]) encoding.writeVarUint(ok, n);
    expect(validateUpdate(server, encoding.toUint8Array(ok), model)).toEqual({ ok: true });
  });

  it('refuses a bad element hidden among valid content', () => {
    const server = base();
    const update = server.raw((d) => {
      frag(d).insert(0, [element('paragraph', {}, [textOf('fine')])]);
      frag(d).insert(1, [element('heading', { level: 1 }, [textOf('also fine', { bold: {} })])]);
      (frag(d).get(1) as Y.XmlElement).insert(0, [textOf('x', { link: { href: 'javascript:1' } })]);
    });
    expect(server.offer(update).ok).toBe(false);
  });
});

describe('pages stored before M8', () => {
  /** A page with content honest editors never wrote, stored without checks (as M6/M7 allowed). */
  const legacy = () => {
    const server = new Server();
    server.offer(new HonestClient().write(doc(p('keep me'))));
    const junk = server.raw((d) => {
      const el = new Y.XmlElement('script');
      el.insert(0, [new Y.XmlText('alert(1)')]);
      d.getXmlFragment(DOCUMENT_FRAGMENT).insert(0, [el]);
      (d.getXmlFragment(DOCUMENT_FRAGMENT).get(1) as Y.XmlElement).setAttribute(
        'textAlign',
        'evil',
      );
      d.getMap('extra').set('k', 'v');
    });
    Y.applyUpdate(server.doc, junk); // bypassing validation, as before M8
    return server;
  };

  it('finds what breaks the rules, by category only', () => {
    const server = legacy();
    const problems = checkStoredState([Y.encodeStateAsUpdate(server.doc)], model);
    expect(problems).toEqual({ 'unexpected-root': 1, 'unknown-node': 1, 'invalid-attribute': 1 });
    expect(problemCount(problems)).toBe(3);
    expect(JSON.stringify(problems)).not.toMatch(/alert|keep|evil|extra/);
  });

  it('finds nothing wrong in a page an editor wrote', () => {
    const c = new HonestClient();
    c.write(RICH);
    expect(checkStoredState([Y.encodeStateAsUpdate(c.doc)], model)).toEqual({});
  });

  it('lets an editor delete old content, and edit what fits', () => {
    const server = legacy();
    const c = new HonestClient();
    server.syncTo(c);
    // What y-prosemirror does with content it can't show: deletes it.
    const update = server.raw((d) => d.getXmlFragment(DOCUMENT_FRAGMENT).delete(0, 1));
    expect(server.offer(update)).toEqual({ ok: true });
    const fix = server.raw((d) =>
      (d.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement).setAttribute(
        'textAlign',
        'left',
      ),
    );
    expect(server.offer(fix)).toEqual({ ok: true });
    // Adding to old content that breaks the rules is still refused.
    const server2 = legacy();
    const into = server2.raw((d) =>
      (d.getXmlFragment(DOCUMENT_FRAGMENT).get(0) as Y.XmlElement).insert(0, [
        new Y.XmlText('more'),
      ]),
    );
    expect(server2.offer(into)).toEqual({ ok: false, reason: 'unknown-node' });
  });
});

// ---- updates crafted against how Yjs integrates them (M8 review) ---------------------------------

describe('validateUpdate: where Yjs really puts things', () => {
  const K = 777;
  type S = Y.Item | Y.GC | Y.Skip;
  const at = (clock: number, client = K) => Y.createID(client, clock);

  /** A raw v1 update with exactly these entries (a client may be listed twice). */
  function encode(entries: [number, S[]][]): Uint8Array {
    const e = new Y.UpdateEncoderV1();
    encoding.writeVarUint(e.restEncoder, entries.length);
    for (const [client, structs] of entries) {
      encoding.writeVarUint(e.restEncoder, structs.length);
      e.writeClient(client);
      encoding.writeVarUint(e.restEncoder, structs[0]!.id.clock);
      for (const s of structs) {
        if (s instanceof Y.Skip) {
          e.writeInfo(10);
          encoding.writeVarUint(e.restEncoder, s.length);
        } else s.write(e, 0);
      }
    }
    encoding.writeVarUint(e.restEncoder, 0);
    return e.toUint8Array();
  }
  const item = (clock: number, o: { origin?: Y.ID; parent?: string | Y.ID }, content: unknown) =>
    new Y.Item(
      at(clock),
      null,
      o.origin ?? null,
      null,
      null,
      (o.parent ?? null) as never,
      null,
      content as never,
    );
  const el = (name: string) => new Y.ContentType(new Y.XmlElement(name));

  /** The server after client K wrote `build`. */
  function serverWith(build: (d: Y.Doc) => void): { doc: Y.Doc; client: Y.Doc } {
    const client = new Y.Doc();
    client.clientID = K;
    build(client);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(client));
    return { doc, client };
  }
  const names = (d: Y.Doc) =>
    frag(d)
      .toArray()
      .map((n: unknown) => (n instanceof Y.XmlElement ? n.nodeName : typeof n));
  /** Applies `u` only if accepted, as the server does. */
  function offer(doc: Y.Doc, u: Uint8Array) {
    const v = validateUpdate(doc, u, model);
    if (v.ok) Y.applyUpdate(doc, u);
    return v;
  }

  it('resolves clocks the server already has to its own items, not the update’s copy of them', () => {
    // Yjs skips the re-sent clocks and puts the new item next to the server's paragraph, at the top
    // level. Claiming those clocks were collected (GC) must not make the item look harmless.
    const { doc } = serverWith((d) => frag(d).insert(0, [new Y.XmlElement('paragraph')]));
    const u = encode([[K, [new Y.GC(at(0), 1), item(1, { origin: at(0) }, el('script'))]]]);
    expect(offer(doc, u)).toEqual({ ok: false, reason: 'unknown-node' });
    const probe = new Y.Doc();
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(probe, u);
    expect(names(probe)).toEqual(['paragraph', 'script']); // what accepting it would have done
    expect(names(doc)).toEqual(['paragraph']);
  });

  it('refuses an update that lists a client twice (Yjs keeps only the last entry)', () => {
    const doc = new Y.Doc();
    const u = encode([
      [K, [new Y.GC(at(0), 1), new Y.GC(at(1), 1), new Y.GC(at(2), 1)]],
      [
        K,
        [item(0, { parent: 'default' }, el('paragraph')), item(1, { origin: at(0) }, el('script'))],
      ],
    ]);
    expect(offer(doc, u)).toEqual({ ok: false, reason: 'malformed' });
    expect(names(doc)).toEqual([]);
  });

  it('refuses a client listed twice even when its entries line up (Yjs would ignore the first)', () => {
    // Another client's iframe "follows" K:0, which the first entry claims was collected. Yjs drops
    // that entry, holds the iframe until K:0 exists, then puts it next to the real K:0.
    const B = 5;
    const iframe = new Y.Item(Y.createID(B, 0), null, at(0), null, null, null, null, el('iframe'));
    const u = encode([
      [K, [new Y.GC(at(0), 1)]],
      [K, [item(1, { origin: at(0) }, el('paragraph'))]],
      [B, [iframe]],
    ]);
    const doc = new Y.Doc();
    expect(offer(doc, u)).toEqual({ ok: false, reason: 'malformed' });
    // What accepting it would have done:
    const probe = new Y.Doc();
    Y.applyUpdate(probe, u);
    Y.applyUpdate(probe, encode([[K, [item(0, { parent: 'default' }, el('paragraph'))]]]));
    expect(names(probe)).toContain('iframe');
  });

  it('refuses a struct whose new part Yjs would link into another list than it claims', () => {
    // Server: K:0 paragraph, K:1 its text, K:2 'a', K:3 a second paragraph. The struct K:3–4 says
    // "text in the first paragraph", but Yjs links its new part (K:4) after K:3, at the top level.
    const { doc } = serverWith((d) => {
      const p = new Y.XmlElement('paragraph');
      frag(d).insert(0, [p]);
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, 'a');
      frag(d).insert(1, [new Y.XmlElement('paragraph')]);
    });
    const u = encode([[K, [item(3, { parent: at(1) }, new Y.ContentString('xy'))]]]);
    expect(offer(doc, u)).toEqual({ ok: false, reason: 'malformed' });
    expect(frag(doc).toString()).toBe('<paragraph>a</paragraph><paragraph></paragraph>');
  });

  it('refuses a struct whose new part would follow a collected item', () => {
    // K's paragraph is deleted and collected; a struct re-using its clocks then continues after it.
    const { doc } = serverWith((d) => {
      const p = new Y.XmlElement('paragraph');
      frag(d).insert(0, [p]);
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, 'ab');
    });
    const keep = new Y.Doc();
    keep.clientID = 1;
    Y.applyUpdate(keep, Y.encodeStateAsUpdate(doc));
    frag(keep).insert(1, [new Y.XmlElement('paragraph')]);
    frag(keep).delete(0, 1);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(keep, Y.encodeStateVector(doc)));
    expect(Y.getItem(doc.store, at(3))).toBeInstanceOf(Y.GC);
    const u = encode([[K, [item(3, { origin: at(0, 1) }, new Y.ContentString('xy'))]]]);
    expect(validateUpdate(doc, u, model)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('accepts an honest overlap: a sync reply repeating part of an update already sent', () => {
    const c = new HonestClient();
    c.doc.clientID = K;
    const server = new Server();
    expect(server.offer(c.write(doc(p('ab'))))).toEqual({ ok: true });
    const sv = Y.encodeStateVector(server.doc);
    const first = c.write(doc(p('abcd')));
    // The client's own copy merges "ab" and "cd" into one item: its sync reply repeats part of it.
    const reply = Y.encodeStateAsUpdate(c.doc, sv);
    expect(server.offer(first)).toEqual({ ok: true });
    expect(server.offer(reply)).toEqual({ ok: true });
    const merged = c.write(doc(p('abcdef')));
    expect(server.offer(Y.mergeUpdates([first, merged]))).toEqual({ ok: true });
    expect(frag(server.doc).toString()).toBe(frag(c.doc).toString());
  });

  it('never applies held content: filling the gap must cover it, adding to it must come after it', () => {
    const { doc } = serverWith((d) => frag(d).insert(0, [new Y.XmlElement('paragraph')]));
    // K:1 is still on the way; K:2 (a script) arrives first and is held, unchecked and unapplied.
    const held = encode([[K, [item(2, { parent: 'default' }, el('script'))]]]);
    expect(offer(doc, held)).toEqual({ ok: true, held: true });
    expect(names(doc)).toEqual(['paragraph']);
    // Adding to the held part over its clocks, or filling the gap without covering it: refused.
    expect(offer(doc, encode([[K, [item(2, { parent: 'default' }, el('paragraph'))]]]))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(offer(doc, encode([[K, [item(1, { parent: 'default' }, el('paragraph'))]]]))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    // Another client can't build on held clocks.
    expect(
      offer(
        doc,
        encode([
          [
            5,
            [
              new Y.Item(
                at(0, 5),
                null,
                at(2),
                null,
                null,
                null,
                null,
                new Y.ContentType(new Y.XmlElement('paragraph')),
              ),
            ],
          ],
        ]),
      ),
    ).toEqual({ ok: false, reason: 'unknown-parent' });
    // A filler covering it is checked on its own; the held script is superseded, never applied.
    expect(
      offer(
        doc,
        encode([
          [
            K,
            [
              item(1, { parent: 'default' }, el('paragraph')),
              item(2, { parent: 'default' }, el('paragraph')),
            ],
          ],
        ]),
      ),
    ).toEqual({ ok: true });
    expect(doc.store.pendingStructs).toBeNull();
    expect(names(doc)).toEqual(['paragraph', 'paragraph', 'paragraph']);
  });

  it('treats content after a Skip as held', () => {
    const doc = new Y.Doc();
    const u = encode([
      [
        K,
        [
          item(0, { parent: 'default' }, el('paragraph')),
          new Y.Skip(at(1), 1),
          item(2, { parent: 'default' }, el('script')),
        ],
      ],
    ]);
    expect(offer(doc, u)).toEqual({ ok: true, held: true });
    expect(names(doc)).toEqual(['paragraph']);
  });
});
