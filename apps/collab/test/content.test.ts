import { updateYFragment } from '@tiptap/y-tiptap';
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
  const frag = (d: Y.Doc) => d.getXmlFragment(DOCUMENT_FRAGMENT);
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

  it('refuses content whose parent the server does not have', () => {
    const server = base();
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(server.doc));
    const sv0 = Y.encodeStateVector(d);
    frag(d).insert(0, [element('paragraph')]);
    const sv1 = Y.encodeStateVector(d);
    (frag(d).get(0) as Y.XmlElement).insert(0, [textOf('orphan')]);
    expect(server.offer(Y.encodeStateAsUpdate(d, sv1))).toEqual({
      ok: false,
      reason: 'unknown-parent',
    });
    // Both together are fine.
    expect(server.offer(Y.encodeStateAsUpdate(d, sv0))).toEqual({ ok: true });
  });

  it('refuses bytes that are not an update', () => {
    expect(validateUpdate(new Y.Doc(), new Uint8Array([1, 2, 3, 200, 200]), model)).toEqual({
      ok: false,
      reason: 'malformed',
    });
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
