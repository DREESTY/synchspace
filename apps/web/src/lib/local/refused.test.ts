import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { contains, editsOf, plainText, recover, refusedBefore, union } from './refused';

/** A page with paragraphs, as the editor writes it. */
function page(...paragraphs: string[]) {
  const doc = new Y.Doc();
  const root = doc.getXmlFragment(DOCUMENT_FRAGMENT);
  root.push(
    paragraphs.map((t) => {
      const p = new Y.XmlElement('paragraph');
      p.push([new Y.XmlText(t)]);
      return p;
    }),
  );
  return doc;
}
/** Someone else's device: the same page, edited on its own. */
function edited(from: Y.Doc, edit: (doc: Y.Doc) => void) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(from));
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  edit(doc);
  return { doc, update: Y.mergeUpdates(updates) };
}
const text = (doc: Y.Doc, i: number) =>
  (doc.getXmlFragment(DOCUMENT_FRAGMENT).get(i) as Y.XmlElement).get(0) as Y.XmlText;

describe('what the user can read of refused edits', () => {
  it('their text in page order, without the text of the page around it', () => {
    const { doc, update } = edited(page('Salary: secret figure', 'Other'), (d) => {
      text(d, 1).insert(5, ' notes');
      text(d, 0).insert(0, 'My '); // typed later, stands earlier
      text(d, 0).insert(text(d, 0).length, ' end');
      const p = new Y.XmlElement('heading');
      p.push([new Y.XmlText('All mine')]);
      d.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
    });
    const content = recover(doc, update);
    expect(content).toEqual({
      blocks: [
        { kind: 'paragraph', runs: ['My ', ' end'], partial: true },
        { kind: 'paragraph', runs: [' notes'], partial: true },
        { kind: 'heading', runs: ['All mine'], partial: false },
      ],
      removed: false,
      exact: true,
    });
    expect(plainText(content)).toBe('My … end\n notes\nAll mine');
    expect(JSON.stringify(content)).not.toMatch(/secret|Other/);
  });

  it('says when edits only removed text', () => {
    const { doc, update } = edited(page('Hello world'), (d) => text(d, 0).delete(0, 5));
    expect(recover(doc, update)).toEqual({ blocks: [], removed: true, exact: true });
  });

  it('text typed and deleted again is not shown, nor counted as removed from the page', () => {
    const { doc, update } = edited(page('Page'), (d) => {
      text(d, 0).insert(4, 'typo kept');
      text(d, 0).delete(4, 5);
    });
    expect(recover(doc, update)).toMatchObject({
      blocks: [{ runs: ['kept'] }],
      removed: false,
    });
  });

  it('without the page at hand, the text is still found, and marked as approximate', () => {
    const { update } = edited(page('Base'), (d) => text(d, 0).insert(4, ' my addition'));
    const alone = new Y.Doc();
    Y.applyUpdate(alone, update);
    const content = recover(alone, update);
    expect(content.exact).toBe(false);
    expect(plainText(content)).toBe(' my addition');
  });
});

describe('recognising refused edits', () => {
  it('finds inserted content again, merged with other edits, at any later time', () => {
    const base = page('x');
    const { doc, update } = edited(base, (d) => text(d, 0).insert(1, 'refused'));
    const refusals = [{ at: 100, reason: 'read-only' as const, edits: editsOf(update) }];
    text(doc, 0).insert(0, 'later ');
    const all = Y.diffUpdate(Y.encodeStateAsUpdate(doc), Y.encodeStateVector(base));
    expect(refusedBefore(refusals, all, 200)).toBe('read-only');
    const other = edited(base, (d) => text(d, 0).insert(1, 'refused')); // same words, new edit
    expect(refusedBefore(refusals, other.update, 200)).toBeNull();
  });

  it('a deletion counts only for edits begun before the refusal: it may be made again later', () => {
    const { update } = edited(page('word'), (d) => text(d, 0).delete(0, 4));
    const refusals = [{ at: 100, reason: 'read-only' as const, edits: editsOf(update) }];
    expect(refusedBefore(refusals, update, 50)).toBe('read-only');
    expect(refusedBefore(refusals, update, 101)).toBeNull();
  });

  it('containment joins adjacent refusals and notices anything new', () => {
    const base = page('x');
    const { doc, update: first } = edited(base, (d) => text(d, 0).insert(1, 'ab'));
    const seen = Y.encodeStateVector(doc);
    text(doc, 0).insert(3, 'cd');
    const second = Y.encodeStateAsUpdate(doc, seen);
    const both = Y.mergeUpdates([first, second]);
    expect(contains(editsOf(first), editsOf(both))).toBe(false);
    expect(contains(union([editsOf(first), editsOf(second)]), editsOf(both))).toBe(true);
  });
});
