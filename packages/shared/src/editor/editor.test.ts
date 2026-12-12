import { getSchema, type JSONContent } from '@tiptap/core';
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  DOCUMENT_FRAGMENT,
  documentExtensions,
  HIGHLIGHT_COLORS,
  paletteName,
  safeHref,
  TEXT_COLORS,
} from './index.js';

describe('safeHref', () => {
  it.each([
    ['https://example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
    ['HTTP://Example.COM', 'http://example.com/'],
    ['  https://example.com  ', 'https://example.com/'],
    ['example.com/docs', 'https://example.com/docs'],
    ['www.example.co.uk:8080/x', 'https://www.example.co.uk:8080/x'],
    ['mailto:ada@example.com', 'mailto:ada@example.com'],
    ['mailto:ada@example.com?subject=Hi', 'mailto:ada@example.com?subject=Hi'],
  ])('allows %s', (input, expected) => {
    expect(safeHref(input)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0000javascript:alert(1)',
    'javascript :alert(1)',
    '&#106;avascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com',
    '//evil.example/x',
    '/relative/path',
    '#fragment',
    'https://user:pass@example.com',
    'https://',
    'mailto:',
    'mailto:"><script>@x',
    'not a link',
    '',
    null,
    undefined,
    `https://example.com/${'a'.repeat(2100)}`,
  ])('refuses %j', (input) => {
    expect(safeHref(input as string)).toBeNull();
  });
});

describe('palette colours', () => {
  it('accepts palette names and the palette’s own colours, nothing else', () => {
    expect(paletteName(TEXT_COLORS, 'red')).toBe('red');
    expect(paletteName(TEXT_COLORS, ' RED ')).toBe('red');
    expect(paletteName(TEXT_COLORS, '#DC2626')).toBe('red');
    expect(paletteName(TEXT_COLORS, 'rgb(220, 38, 38)')).toBe('red');
    expect(paletteName(HIGHLIGHT_COLORS, '#fef08a')).toBe('yellow');
    for (const bad of [
      '#123456',
      'url(https://tracker.example/x.png)',
      'var(--secret)',
      'red; background: url(x)',
      'expression(alert(1))',
      'rgb(999,0,0)',
      '',
      null,
    ])
      expect(paletteName(TEXT_COLORS, bad)).toBeNull();
  });
});

describe('document schema', () => {
  const schema = getSchema(documentExtensions());

  it('has the M6 blocks and marks, the M7 attachment nodes, and no history of its own', () => {
    const nodes = Object.keys(schema.nodes);
    for (const n of [
      'paragraph',
      'heading',
      'bulletList',
      'orderedList',
      'listItem',
      'taskList',
      'taskItem',
      'blockquote',
      'codeBlock',
      'horizontalRule',
      'hardBreak',
    ])
      expect(nodes).toContain(n);
    const marks = Object.keys(schema.marks);
    for (const m of [
      'bold',
      'italic',
      'underline',
      'strike',
      'code',
      'link',
      'textStyle',
      'highlight',
    ])
      expect(marks).toContain(m);
    // M7: uploaded images and PDF cards.
    expect(nodes).toContain('image');
    expect(nodes).toContain('fileAttachment');
    const names = documentExtensions().map((e) => e.name);
    expect(names).not.toContain('undoRedo');
  });

  it('JSON → Yjs → JSON is identical for every node, mark and attribute (no drift)', () => {
    const json: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1, textAlign: 'center' },
          content: [{ type: 'text', text: 'Plan' }],
        },
        {
          type: 'heading',
          attrs: { level: 3, textAlign: null },
          content: [{ type: 'text', text: 'Small' }],
        },
        {
          type: 'paragraph',
          attrs: { textAlign: 'justify' },
          content: [
            { type: 'text', text: 'B', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'I', marks: [{ type: 'italic' }] },
            { type: 'text', text: 'U', marks: [{ type: 'underline' }] },
            { type: 'text', text: 'S', marks: [{ type: 'strike' }] },
            { type: 'text', text: 'c', marks: [{ type: 'code' }] },
            {
              type: 'text',
              text: 'red',
              marks: [{ type: 'textStyle', attrs: { textColor: 'red' } }],
            },
            {
              type: 'text',
              text: 'hl',
              marks: [{ type: 'highlight', attrs: { color: 'yellow' } }],
            },
            {
              type: 'text',
              text: 'link',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/' } }],
            },
            { type: 'hardBreak' },
            { type: 'text', text: 'after' },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  attrs: { textAlign: null },
                  content: [{ type: 'text', text: 'one' }],
                },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 3, type: null },
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  attrs: { textAlign: null },
                  content: [{ type: 'text', text: 'three' }],
                },
              ],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [
                {
                  type: 'paragraph',
                  attrs: { textAlign: null },
                  content: [{ type: 'text', text: 'done' }],
                },
              ],
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [
                {
                  type: 'paragraph',
                  attrs: { textAlign: null },
                  content: [{ type: 'text', text: 'todo' }],
                },
              ],
            },
          ],
        },
        {
          type: 'blockquote',
          content: [
            {
              type: 'paragraph',
              attrs: { textAlign: null },
              content: [{ type: 'text', text: 'quote' }],
            },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const a = 1;' }],
        },
        { type: 'horizontalRule' },
      ],
    };
    // Normalise once through the schema (fills defaults), then the Yjs round trip must not change it.
    const normalised = schema.nodeFromJSON(json).toJSON() as JSONContent;
    const ydoc = prosemirrorJSONToYDoc(schema, normalised, DOCUMENT_FRAGMENT);
    // Yjs leaves out attributes that hold their default (null); read back through the schema, the
    // document must be the same, node for node, mark for mark, attribute for attribute.
    const read = (j: JSONContent) => schema.nodeFromJSON(j).toJSON() as JSONContent;
    const back = yDocToProsemirrorJSON(ydoc, DOCUMENT_FRAGMENT) as JSONContent;
    expect(read(back)).toEqual(normalised);
    expect(schema.nodeFromJSON(back).eq(schema.nodeFromJSON(normalised))).toBe(true);
    // Nothing set was lost on the way: every non-default value survives in the raw Yjs JSON.
    for (const v of [
      'center',
      'justify',
      'red',
      'yellow',
      'https://example.com/',
      'ts',
      '"checked":true',
      '"start":3',
    ])
      expect(JSON.stringify(back)).toContain(v);

    // And through the binary update a server stores and replays.
    const replayed = new Y.Doc();
    Y.applyUpdate(replayed, Y.encodeStateAsUpdate(ydoc));
    expect(read(yDocToProsemirrorJSON(replayed, DOCUMENT_FRAGMENT) as JSONContent)).toEqual(
      normalised,
    );
  });

  it('renders stored values only after checking them again', () => {
    // A value written into Yjs directly by another client, not parsed by this editor.
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'x',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
            {
              type: 'text',
              text: 'y',
              marks: [{ type: 'textStyle', attrs: { textColor: 'url(https://t.example)' } }],
            },
            {
              type: 'text',
              text: 'z',
              marks: [{ type: 'highlight', attrs: { color: 'red;position:fixed' } }],
            },
          ],
        },
      ],
    });
    const spec = (mark: string) => {
      const node = doc.firstChild!.content;
      let out: unknown;
      node.forEach((child) => {
        const m = child.marks.find((x) => x.type.name === mark);
        if (m) out = m.type.spec.toDOM!(m, true);
      });
      return out as [string, Record<string, string>];
    };
    const [, linkAttrs] = spec('link');
    expect(linkAttrs.href).toBeUndefined();
    expect(linkAttrs.rel).toBe('noopener noreferrer nofollow');
    expect(linkAttrs.target).toBe('_blank');
    expect(spec('textStyle')[1]).not.toHaveProperty('data-text-color');
    expect(JSON.stringify(spec('textStyle'))).not.toContain('url(');
    expect(spec('highlight')[1]).not.toHaveProperty('data-color');
    expect(JSON.stringify(spec('highlight'))).not.toContain('position');
  });

  // Content also arrives from other clients through Yjs, where nothing parsed it: every attribute
  // is re-checked when rendered. This walks the whole schema, so a new extension is covered too.
  it('renders no attribute of any node or mark into styles, classes, handlers or unsafe links', () => {
    const hostile = [
      'x fixed inset-0 z-50',
      'left; position:fixed; background:url(https://evil.example/t)',
      'javascript:alert(1)',
      '" onmouseover="alert(1)',
      '<img src=x onerror=alert(1)>',
    ];
    const attrsOf = (spec: unknown, out: Record<string, unknown>[] = []) => {
      if (!Array.isArray(spec)) return out;
      const [, maybeAttrs, ...rest] = spec as unknown[];
      const children = [...rest];
      if (maybeAttrs && typeof maybeAttrs === 'object' && !Array.isArray(maybeAttrs)) {
        out.push(maybeAttrs as Record<string, unknown>);
      } else children.unshift(maybeAttrs);
      for (const c of children) attrsOf(c, out);
      return out;
    };
    const check = (where: string, spec: unknown) => {
      for (const attrs of attrsOf(spec)) {
        for (const [key, value] of Object.entries(attrs)) {
          if (value === null || value === undefined) continue;
          const v = String(value);
          expect(key.toLowerCase().startsWith('on'), `${where}: ${key}`).toBe(false);
          expect(['src', 'srcset', 'srcdoc', 'formaction'], `${where}: ${key}`).not.toContain(key);
          if (key === 'style')
            expect(v, where).toMatch(/^text-align: (left|center|right|justify)$/);
          if (key === 'class') expect(v, where).toMatch(/^language-[a-z0-9][a-z0-9+#._-]*$/i);
          if (key === 'href') expect(safeHref(v), where).toBe(v);
        }
      }
    };
    let checked = 0;
    for (const type of Object.values(schema.nodes)) {
      if (!type.spec.toDOM) continue;
      for (const name of Object.keys(type.spec.attrs ?? {})) {
        for (const h of hostile) {
          check(`${type.name}.${name}=${h}`, type.spec.toDOM(type.create({ [name]: h })));
          checked++;
        }
      }
    }
    for (const type of Object.values(schema.marks)) {
      for (const name of Object.keys(type.spec.attrs ?? {})) {
        for (const h of hostile) {
          check(`${type.name}.${name}=${h}`, type.spec.toDOM!(type.create({ [name]: h }), true));
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(20); // codeBlock, heading, lists, link, colours, alignment…
  });
});
