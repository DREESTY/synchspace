import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { isCaretCursor, isPresenceColor } from './presence.js';

describe('isCaretCursor', () => {
  it('accepts what the caret extension sends', () => {
    const doc = new Y.Doc();
    const text = doc.getXmlFragment('default');
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('hello')]);
    text.insert(0, [p]);
    const rel = Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(p.get(0) as Y.XmlText, 2),
    );
    const root = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, 0, -1));
    expect(isCaretCursor({ anchor: rel, head: root })).toBe(true);
    expect(isCaretCursor(JSON.parse(JSON.stringify({ anchor: rel, head: rel })))).toBe(true);
    expect(isCaretCursor(null)).toBe(true);
  });

  it.each([
    ['null positions', { anchor: null, head: null }],
    ['missing head', { anchor: {} }],
    ['extra key', { anchor: {}, head: {}, x: 1 }],
    ['string id', { anchor: { type: { client: 'x', clock: 1 } }, head: {} }],
    ['negative clock', { anchor: { item: { client: 1, clock: -1 } }, head: {} }],
    ['fractional client', { anchor: { item: { client: 1.5, clock: 1 } }, head: {} }],
    ['id with extra key', { anchor: { item: { client: 1, clock: 1, z: 0 } }, head: {} }],
    ['unknown position key', { anchor: { __proto__x: 1 }, head: {} }],
    ['long tname', { anchor: { tname: 'x'.repeat(65) }, head: {} }],
    ['array', { anchor: [], head: [] }],
    ['string', 'cursor'],
  ])('rejects %s', (_name, value) => {
    expect(isCaretCursor(value)).toBe(false);
  });
});

describe('isPresenceColor', () => {
  it('accepts #rrggbb only', () => {
    expect(isPresenceColor('#a1B2c3')).toBe(true);
    for (const v of ['red', '#abc', '#abcdefg', 'url(x)', '#12345g', 1, null]) {
      expect(isPresenceColor(v)).toBe(false);
    }
  });
});
