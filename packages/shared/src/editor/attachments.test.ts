import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import { describe, expect, it } from 'vitest';
import {
  altTextOf,
  attachmentIdOf,
  DOCUMENT_FRAGMENT,
  documentExtensions,
  imageAlignOf,
  imageWidthOf,
} from './index.js';

const ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const schema = getSchema(documentExtensions());

describe('attachment attribute checks', () => {
  it('accepts only UUID attachment ids', () => {
    expect(attachmentIdOf(ID)).toBe(ID);
    expect(attachmentIdOf(ID.toUpperCase())).toBe(ID);
    for (const bad of ['', 'x', `${ID}/../x`, 'https://evil.example/a.png', 42, null, {}])
      expect(attachmentIdOf(bad)).toBeNull();
  });

  it('keeps widths, alignments and alt text to their allowed values', () => {
    expect(imageWidthOf(50)).toBe(50);
    expect(imageWidthOf('75')).toBe(75);
    for (const bad of [0, 33, 1000, '100%', 'calc(1px)', null]) expect(imageWidthOf(bad)).toBe(100);
    expect(imageAlignOf('left')).toBe('left');
    for (const bad of ['justify', 'left;position:fixed', 1])
      expect(imageAlignOf(bad)).toBe('center');
    expect(altTextOf('A chart\nof sales\u0000')).toBe('A chart of sales');
    expect(altTextOf('x'.repeat(900))).toHaveLength(500);
    expect(altTextOf(5)).toBe('');
  });
});

describe('attachment nodes', () => {
  it('round-trip through Yjs unchanged', () => {
    const json = {
      type: 'doc',
      content: [
        { type: 'image', attrs: { attachmentId: ID, alt: 'Chart', width: 50, align: 'left' } },
        { type: 'fileAttachment', attrs: { attachmentId: ID } },
        { type: 'paragraph' },
      ],
    };
    const normalised = schema.nodeFromJSON(json).toJSON();
    const ydoc = prosemirrorJSONToYDoc(schema, normalised, DOCUMENT_FRAGMENT);
    expect(schema.nodeFromJSON(yDocToProsemirrorJSON(ydoc, DOCUMENT_FRAGMENT)).toJSON()).toEqual(
      normalised,
    );
  });

  it('render only data attributes: no src, no URL, no style', () => {
    const img = schema.nodes.image!.create({
      attachmentId: 'https://tracker.example/pixel.gif',
      alt: '" onerror="alert(1)',
      width: 'calc(100vw)',
      align: 'center;position:fixed',
    });
    const [tag, attrs] = schema.nodes.image!.spec.toDOM!(img) as [string, Record<string, string>];
    expect(tag).toBe('figure');
    expect(attrs).toEqual({
      'data-type': 'image',
      'data-alt': '" onerror="alert(1)', // an attribute value, never markup
      'data-width': '100',
      'data-align': 'center',
    });
    const file = schema.nodes.fileAttachment!.create({ attachmentId: ID });
    expect(schema.nodes.fileAttachment!.spec.toDOM!(file)).toEqual([
      'div',
      { 'data-type': 'file-attachment', 'data-attachment-id': ID },
    ]);
  });
});
