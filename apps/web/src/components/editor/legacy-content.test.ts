import { Editor } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOCUMENT_FRAGMENT, documentExtensions } from '@syncspace/shared/editor';
import { guardRootContent, ROOT_CLEANUP } from '@/lib/collab/root-guard';

/**
 * A page stored before the content rules (M8) may hold anything a modified client wrote. Opening
 * it must not break the editor; what the schema can't show is dropped by the editor (the server
 * kept a backup first), and the rest stays readable.
 */
let editors: Editor[] = [];
afterEach(() => {
  for (const e of editors) e.destroy();
  editors = [];
});

/** The stored page's content, as the server sends it. */
function legacyUpdate(): Uint8Array {
  const d = new Y.Doc();
  const root = d.getXmlFragment(DOCUMENT_FRAGMENT);
  const keep = new Y.XmlElement('paragraph');
  keep.insert(0, [new Y.XmlText('keep me')]);
  const script = new Y.XmlElement('script');
  script.insert(0, [new Y.XmlText('alert(1)')]);
  const badAttr = new Y.XmlElement('paragraph');
  badAttr.setAttribute('textAlign', 'javascript:alert(1)');
  badAttr.insert(0, [new Y.XmlText('aligned')]);
  const nested = new Y.XmlElement('bulletList'); // a list item missing: invalid content
  nested.insert(0, [new Y.XmlElement('iframe')]);
  root.insert(0, [script, keep, new Y.XmlText('loose text'), badAttr, nested]);
  root.insert(5, [new Y.XmlText('more loose text')]);
  d.getMap('extra').set('k', 'v');
  return Y.encodeStateAsUpdate(d);
}

/** A client's document as the session sets it up: guarded, then filled by the server. */
function clientDoc(): { doc: Y.Doc; sent: Uint8Array[] } {
  const doc = new Y.Doc();
  const sent: Uint8Array[] = [];
  guardRootContent(doc.getXmlFragment(DOCUMENT_FRAGMENT), () => ROOT_CLEANUP);
  doc.on('update', (u: Uint8Array, origin: unknown) => origin === ROOT_CLEANUP && sent.push(u));
  return { doc, sent };
}

function open(doc: Y.Doc): Editor {
  const element = document.createElement('div');
  const e = new Editor({
    element,
    extensions: [
      ...documentExtensions(),
      Collaboration.configure({ document: doc, field: DOCUMENT_FRAGMENT }),
    ],
  });
  editors.push(e);
  return e;
}

describe('pages stored before the content rules', () => {
  it('would break the editor without the guard (top-level text)', () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, legacyUpdate(), 'server');
    expect(() => open(doc)).toThrow();
  });

  it('open without errors, keep what fits, and never show scripts or frames', () => {
    const { doc, sent } = clientDoc();
    Y.applyUpdate(doc, legacyUpdate(), 'server');
    const e = open(doc);
    const html = e.getHTML();
    expect(html).toContain('keep me');
    expect(html).toContain('aligned');
    expect(html).not.toMatch(/<script|<iframe|alert\(1\)|javascript:|loose text/);
    expect(e.view.dom.querySelector('script, iframe')).toBeNull();
    // The removal is an ordinary change: deletions only, sent to the server and saved there.
    expect(sent.length).toBe(1);
    const removal = Y.decodeUpdate(sent[0]!);
    expect(removal.structs).toEqual([]);
    expect(removal.ds.clients.size).toBeGreaterThan(0);
  });

  it('also when the content arrives after the editor opened (sync after connect)', () => {
    const { doc } = clientDoc();
    const e = open(doc);
    Y.applyUpdate(doc, legacyUpdate(), 'server');
    expect(e.getHTML()).toContain('keep me');
    expect(e.getHTML()).not.toContain('loose text');
  });

  it('let two editors open the same page and keep editing it together', () => {
    const a = clientDoc().doc;
    const b = clientDoc().doc;
    a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'b' && Y.applyUpdate(b, u, 'a'));
    b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'a' && Y.applyUpdate(a, u, 'b'));
    Y.applyUpdate(a, legacyUpdate(), 'server');
    const ea = open(a);
    const eb = open(b);
    ea.commands.insertContentAt(1, 'A ');
    eb.commands.insertContentAt(1, 'B ');
    expect(ea.getHTML()).toBe(eb.getHTML());
    expect(ea.getText()).toContain('keep me');
  });
});
