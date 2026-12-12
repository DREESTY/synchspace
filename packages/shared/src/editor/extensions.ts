/// <reference lib="dom" />
import { Extension, type AnyExtension } from '@tiptap/core';
import { Highlight } from '@tiptap/extension-highlight';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TextAlign } from '@tiptap/extension-text-align';
import { TextStyle } from '@tiptap/extension-text-style';
import { Link } from '@tiptap/extension-link';
import { StarterKit } from '@tiptap/starter-kit';
import { HIGHLIGHT_COLORS, paletteName, TEXT_COLORS } from './colors.js';
import { LINK_PROTOCOLS, LINK_RENDER_ATTRIBUTES, safeHref } from './links.js';

/**
 * The document schema: one list of extensions, shared by the web editor (M6) and the collab server
 * (templates, M8), so both read and write exactly the same structure (ARCHITECTURE §1, "schema
 * drift" in the risk table).
 *
 * The schema is also the paste filter: ProseMirror parses pasted HTML through it, so elements and
 * attributes it doesn't define (scripts, iframes, event handlers, inline styles other than the
 * ones below) never enter the document. Values that can reach rendering are validated twice, on
 * the way in and on the way out, because another client can write Yjs without this parser.
 */

export const HEADING_LEVELS = [1, 2, 3] as const;
export const TEXT_ALIGNMENTS = ['left', 'center', 'right', 'justify'] as const;

/** Links: allowed protocols only, sanitised on input and render, always `noopener` in a new tab. */
export const SafeLink = Link.extend({
  // Stored links carry no `rel`/`target`/`class` of their own: rendering decides those.
  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (element: HTMLElement) => safeHref(element.getAttribute('href')),
      },
    };
  },
  renderHTML({ HTMLAttributes }) {
    const href = safeHref(HTMLAttributes.href as string | null | undefined);
    return ['a', { ...(href ? { href } : {}), ...LINK_RENDER_ATTRIBUTES }, 0];
  },
}).configure({
  protocols: [...LINK_PROTOCOLS],
  defaultProtocol: 'https',
  autolink: true,
  linkOnPaste: true,
  openOnClick: false,
  isAllowedUri: (url) => safeHref(url) !== null,
  shouldAutoLink: (url) => safeHref(url) !== null,
});

/** Text colour from the palette (`setTextColor('red')`), stored on the textStyle mark. */
export const TextColor = Extension.create({
  name: 'textColor',
  addGlobalAttributes() {
    return [
      {
        types: ['textStyle'],
        attributes: {
          textColor: {
            default: null,
            parseHTML: (element: HTMLElement) =>
              paletteName(TEXT_COLORS, element.getAttribute('data-text-color')) ??
              paletteName(TEXT_COLORS, element.style.color),
            renderHTML: (attributes: Record<string, unknown>) => {
              const name = paletteName(TEXT_COLORS, attributes.textColor as string | null);
              return name ? { 'data-text-color': name } : {};
            },
          },
        },
      },
    ];
  },
  addCommands() {
    return {
      setTextColor:
        (name: string) =>
        ({ chain }) => {
          const color = paletteName(TEXT_COLORS, name);
          if (!color) return false;
          return chain().setMark('textStyle', { textColor: color }).run();
        },
      unsetTextColor:
        () =>
        ({ chain }) =>
          chain().setMark('textStyle', { textColor: null }).removeEmptyTextStyle().run(),
    };
  },
});

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    textColor: {
      /** Colour the selection with a palette colour ("red"); anything else is refused. */
      setTextColor: (name: string) => ReturnType;
      unsetTextColor: () => ReturnType;
    };
  }
}

/** Highlight from the palette, stored by name. */
export const SafeHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          paletteName(HIGHLIGHT_COLORS, element.getAttribute('data-color')) ??
          paletteName(HIGHLIGHT_COLORS, element.style.backgroundColor),
        renderHTML: (attributes: Record<string, unknown>) => {
          const name = paletteName(HIGHLIGHT_COLORS, attributes.color as string | null);
          return name ? { 'data-color': name } : {};
        },
      },
    };
  },
}).configure({ multicolor: true });

/**
 * The extension list. Undo/redo is left out: with collaboration, history comes from Yjs's own undo
 * manager (only your own changes are undone), which the Collaboration extension provides.
 */
export function documentExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [...HEADING_LEVELS] },
      undoRedo: false,
      link: false,
      // The Collaboration extension owns the document; the trailing empty paragraph would be a
      // write every client makes on open (and a conflict source).
      trailingNode: false,
    }),
    SafeLink,
    TaskList,
    TaskItem.configure({ nested: true }),
    TextStyle,
    TextColor,
    SafeHighlight,
    TextAlign.configure({
      types: ['heading', 'paragraph'],
      alignments: [...TEXT_ALIGNMENTS],
    }),
  ];
}

/** The Yjs XML fragment that holds a page's body (the Collaboration extension's default field). */
export const DOCUMENT_FRAGMENT = 'default';
