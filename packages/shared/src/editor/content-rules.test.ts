import { getSchema, Node, type JSONContent } from '@tiptap/core';
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_TEMPLATES,
  builtInTemplate,
  checkDocumentJSON,
  contentModel,
  documentContentModel,
  DOCUMENT_FRAGMENT,
  documentExtensions,
  isValidAttribute,
  isValidMarkValue,
  MARK_ATTRIBUTE_RULES,
  markNameOfFormatKey,
  MAX_NESTING_DEPTH,
  NODE_ATTRIBUTE_RULES,
  remapAttachmentIds,
  sanitizeDocumentJSON,
} from './index.js';

const schema = getSchema(documentExtensions());
const model = documentContentModel();
const ID = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const ID2 = '0192f3a4-5b6c-7d8e-9f01-23456789abce';

/** Every node and mark with non-default values: what a real editor writes. */
const RICH: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2, textAlign: 'center' },
      content: [{ type: 'text', text: 'H' }],
    },
    {
      type: 'paragraph',
      attrs: { textAlign: 'right' },
      content: [
        {
          type: 'text',
          text: 'b',
          marks: [{ type: 'bold' }, { type: 'italic' }, { type: 'underline' }],
        },
        { type: 'text', text: 's', marks: [{ type: 'strike' }, { type: 'code' }] },
        { type: 'text', text: 'c', marks: [{ type: 'textStyle', attrs: { textColor: 'blue' } }] },
        { type: 'text', text: 'h', marks: [{ type: 'highlight', attrs: { color: 'pink' } }] },
        {
          type: 'text',
          text: 'l',
          marks: [{ type: 'link', attrs: { href: 'mailto:a@example.com' } }],
        },
        { type: 'hardBreak' },
      ],
    },
    {
      type: 'orderedList',
      attrs: { start: 1000, type: 'i' },
      content: [
        {
          type: 'listItem',
          content: [
            { type: 'paragraph' },
            {
              type: 'bulletList',
              content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
            },
          ],
        },
      ],
    },
    {
      type: 'taskList',
      content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph' }] }],
    },
    {
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'q' }] }],
    },
    { type: 'codeBlock', attrs: { language: 'c++' }, content: [{ type: 'text', text: 'x' }] },
    { type: 'horizontalRule' },
    { type: 'image', attrs: { attachmentId: ID, alt: 'A chart', width: 50, align: 'left' } },
    { type: 'fileAttachment', attrs: { attachmentId: ID2 } },
  ],
};

describe('content rules', () => {
  it('has a rule for every node, mark and attribute of the schema, and nothing else', () => {
    expect(Object.keys(NODE_ATTRIBUTE_RULES).sort()).toEqual(Object.keys(schema.nodes).sort());
    expect(Object.keys(MARK_ATTRIBUTE_RULES).sort()).toEqual(Object.keys(schema.marks).sort());
    for (const [name, type] of Object.entries(schema.nodes))
      expect(Object.keys(NODE_ATTRIBUTE_RULES[name]!).sort(), name).toEqual(
        Object.keys(type.spec.attrs ?? {}).sort(),
      );
    for (const [name, type] of Object.entries(schema.marks))
      expect(Object.keys(MARK_ATTRIBUTE_RULES[name]!).sort(), name).toEqual(
        Object.keys(type.spec.attrs ?? {}).sort(),
      );
  });

  it('refuses to build when an extension has no rules, or an attribute has none', () => {
    const Callout = Node.create({ name: 'callout', group: 'block', content: 'inline*' });
    expect(() => contentModel(getSchema([...documentExtensions(), Callout]))).toThrow(
      /node "callout" has no validation rules/,
    );
    const Tagged = Node.create({
      name: 'tagged',
      group: 'block',
      addAttributes: () => ({ tone: { default: null } }),
    });
    expect(() => contentModel(getSchema([...documentExtensions(), Tagged]))).toThrow(/"tagged"/);
  });

  it('accepts everything the editor writes, defaults included', () => {
    const normalised = schema.nodeFromJSON(RICH).toJSON() as JSONContent;
    expect(checkDocumentJSON(normalised)).toEqual([]);
    // Through Yjs and back, the way the collab server reads stored pages.
    const back = yDocToProsemirrorJSON(
      prosemirrorJSONToYDoc(schema, normalised, DOCUMENT_FRAGMENT),
      DOCUMENT_FRAGMENT,
    );
    expect(checkDocumentJSON(back as JSONContent)).toEqual([]);
  });

  it.each([
    ['paragraph', 'textAlign', 'center;position:fixed'],
    ['paragraph', 'textAlign', 'start'],
    ['heading', 'level', 4],
    ['heading', 'level', '1'],
    ['orderedList', 'start', Number.NaN],
    ['orderedList', 'start', 1.5],
    ['orderedList', 'start', '3'],
    ['orderedList', 'type', 'x'.repeat(33)],
    ['orderedList', 'type', 'a\u0000'],
    ['taskItem', 'checked', 'true'],
    ['codeBlock', 'language', 'js onclick=alert(1)'],
    ['codeBlock', 'language', 'x'.repeat(40)],
    ['image', 'attachmentId', 'https://evil.example/a.png'],
    ['image', 'attachmentId', ID.toUpperCase()],
    ['image', 'alt', 'x'.repeat(501)],
    ['image', 'alt', 'line\nbreak'],
    ['image', 'alt', 42],
    ['image', 'width', 33],
    ['image', 'width', '50'],
    ['image', 'align', 'justify'],
    ['image', 'src', 'https://evil.example/a.png'],
    ['image', 'style', 'position:fixed'],
    ['image', 'class', 'fixed inset-0'],
    ['image', 'onerror', 'alert(1)'],
    ['fileAttachment', 'attachmentId', { id: ID }],
    ['fileAttachment', 'href', 'https://evil.example'],
    ['paragraph', 'class', 'x'],
    ['paragraph', 'style', 'x'],
  ])('refuses %s.%s = %j', (node, attr, value) => {
    expect(isValidAttribute(NODE_ATTRIBUTE_RULES[node]!, attr, value)).toBe(false);
  });

  it.each([
    ['link', { href: 'javascript:alert(1)' }],
    ['link', { href: 'data:text/html,x' }],
    ['link', { href: 'https://example.com', target: '_self' }],
    ['link', { href: 'https://example.com', class: 'x' }],
    ['link', { href: 42 }],
    ['textStyle', { textColor: '#123456' }],
    ['textStyle', { textColor: 'red', style: 'x' }],
    ['highlight', { color: 'url(https://t.example)' }],
    ['bold', { x: 1 }],
    ['bold', 'true'],
    ['bold', ['x']],
    ['bold', new Date()],
  ])('refuses the mark %s with %j', (mark, value) => {
    expect(isValidMarkValue(MARK_ATTRIBUTE_RULES[mark]!, value)).toBe(false);
  });

  it('accepts what marks look like in Yjs: attributes, empty objects and null (end of mark)', () => {
    expect(isValidMarkValue(MARK_ATTRIBUTE_RULES.bold!, {})).toBe(true);
    expect(isValidMarkValue(MARK_ATTRIBUTE_RULES.bold!, null)).toBe(true);
    expect(isValidMarkValue(MARK_ATTRIBUTE_RULES.link!, { href: 'https://example.com/' })).toBe(
      true,
    );
    expect(isValidMarkValue(MARK_ATTRIBUTE_RULES.textStyle!, { textColor: null })).toBe(true);
    // Legacy-compatible: any short ordered-list type the M6/M7 editor could keep.
    expect(isValidAttribute(NODE_ATTRIBUTE_RULES.orderedList!, 'type', 'disc')).toBe(true);
  });

  it('reads overlapping marks stored under hashed keys', () => {
    expect(markNameOfFormatKey('link--AbC+/=12')).toBe('link');
    expect(markNameOfFormatKey('bold')).toBe('bold');
    expect(markNameOfFormatKey('script--short')).toBe('script--short');
  });

  it('knows where things may go', () => {
    expect([...model.root].sort()).toEqual(
      [
        'blockquote',
        'bulletList',
        'codeBlock',
        'fileAttachment',
        'heading',
        'horizontalRule',
        'image',
        'orderedList',
        'paragraph',
        'taskList',
      ].sort(),
    );
    expect(model.nodes.get('paragraph')!.text).toBe(true);
    expect([...model.nodes.get('paragraph')!.children]).toEqual(['hardBreak']);
    expect(model.nodes.get('codeBlock')!.marks.size).toBe(0);
    expect(model.nodes.get('bulletList')!.text).toBe(false);
    expect([...model.nodes.get('bulletList')!.children]).toEqual(['listItem']);
    expect(model.nodes.get('image')!.children.size).toBe(0);
    expect(model.nodes.has('doc')).toBe(false);
    expect(model.nodes.has('text')).toBe(false);
  });

  it('finds every kind of problem in a page', () => {
    const bad: JSONContent = {
      type: 'doc',
      content: [
        { type: 'script', content: [{ type: 'text', text: 'alert(1)' }] },
        { type: 'listItem', content: [{ type: 'paragraph' }] },
        {
          type: 'paragraph',
          attrs: { style: 'x' },
          content: [{ type: 'text', text: 'a', marks: [{ type: 'blink' }] }],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'a', marks: [{ type: 'bold' }] }] },
        { type: 'text', text: 'loose' },
        { type: 'image', attrs: { attachmentId: ID, src: 'https://t.example' } },
      ],
    };
    expect(
      checkDocumentJSON(bad)
        .map((p) => p.kind)
        .sort(),
    ).toEqual(
      [
        'invalid-attribute',
        'invalid-attribute',
        'invalid-mark',
        'misplaced-node',
        'misplaced-text',
        'unknown-mark',
        'unknown-node',
      ].sort(),
    );
    // Problems carry categories and schema names only, never text from the page.
    expect(JSON.stringify(checkDocumentJSON(bad))).not.toMatch(/alert|loose|script|blink/);
  });

  it('refuses nesting deeper than the limit', () => {
    let node: JSONContent = { type: 'paragraph' };
    for (let i = 0; i < MAX_NESTING_DEPTH; i++) node = { type: 'blockquote', content: [node] };
    expect(
      checkDocumentJSON({ type: 'doc', content: [node] }).some((p) => p.kind === 'too-deep'),
    ).toBe(true);
  });

  it('sanitising keeps what fits and leaves out the rest', () => {
    const dirty: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'iframe',
          attrs: { src: 'https://evil.example' },
          content: [{ type: 'paragraph' }],
        },
        {
          type: 'paragraph',
          attrs: { textAlign: 'center', style: 'x' },
          content: [
            {
              type: 'text',
              text: 'keep',
              marks: [
                { type: 'bold' },
                { type: 'blink' },
                { type: 'link', attrs: { href: 'javascript:x' } },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: Number.NaN },
          content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
        },
        { type: 'image', attrs: { attachmentId: ID, width: 7, onerror: 'x' } },
      ],
    };
    const clean = sanitizeDocumentJSON(dirty);
    expect(checkDocumentJSON(clean)).toEqual([]);
    expect(JSON.stringify(clean)).not.toMatch(/iframe|evil|blink|javascript|onerror|style|NaN/);
    expect(clean.content!.map((n) => n.type)).toEqual(['paragraph', 'orderedList', 'image']);
    expect(clean.content![0]!.attrs).toEqual({ textAlign: 'center' });
    expect(clean.content![0]!.content![0]!.marks).toEqual([{ type: 'bold' }]);
    expect(clean.content![2]!.attrs).toEqual({ attachmentId: ID });
    // And what's left is a document ProseMirror accepts.
    expect(() => schema.nodeFromJSON(clean)).not.toThrow();
  });

  it('remaps attachment ids, clearing ids that have no copy', () => {
    const NEW = '0192f3a4-5b6c-7d8e-9f01-000000000001';
    const out = remapAttachmentIds(RICH, new Map([[ID, NEW]]));
    const image = out.content!.find((n) => n.type === 'image')!;
    const file = out.content!.find((n) => n.type === 'fileAttachment')!;
    expect(image.attrs).toEqual({ attachmentId: NEW, alt: 'A chart', width: 50, align: 'left' });
    expect(file.attrs).toEqual({});
    expect(JSON.stringify(out)).not.toContain(ID);
    expect(JSON.stringify(out)).not.toContain(ID2);
    expect(JSON.stringify(RICH)).toContain(ID); // the input is not changed
  });

  it('normalises pasted ordered-list type and start (they would be refused by the server)', () => {
    const getAttrs = schema.nodes.orderedList!.spec.parseDOM![0]!.getAttrs!;
    const el = (attrs: Record<string, string>) =>
      ({
        hasAttribute: (n: string) => n in attrs,
        getAttribute: (n: string) => attrs[n] ?? null,
        querySelector: () => null,
      }) as unknown as HTMLElement;
    const pasted = getAttrs(el({ type: 'disc', start: 'abc' })) as Record<string, unknown>;
    expect(pasted.start).toBe(1);
    expect(pasted.type ?? null).toBeNull(); // null attributes are left out (the default)
    expect(getAttrs(el({ type: 'A', start: '7' }))).toMatchObject({ type: 'A', start: 7 });
  });
});

describe('built-in templates', () => {
  it('has the four approved templates with unique, stable keys', () => {
    expect(BUILT_IN_TEMPLATES.map((t) => t.key)).toEqual([
      'meeting-notes',
      'project-brief',
      'decision-record',
      'weekly-plan',
    ]);
    expect(builtInTemplate('weekly-plan')?.title).toBe('Weekly plan');
    expect(builtInTemplate('nope')).toBeUndefined();
  });

  it.each(BUILT_IN_TEMPLATES.map((t) => [t.key, t] as const))(
    '%s is valid in the schema and the content rules, also after Yjs',
    (_key, t) => {
      const node = schema.nodeFromJSON(t.content);
      expect(() => node.check()).not.toThrow();
      expect(checkDocumentJSON(node.toJSON() as JSONContent)).toEqual([]);
      const back = yDocToProsemirrorJSON(
        prosemirrorJSONToYDoc(schema, node.toJSON(), DOCUMENT_FRAGMENT),
        DOCUMENT_FRAGMENT,
      );
      expect(checkDocumentJSON(back as JSONContent)).toEqual([]);
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(0);
    },
  );
});
