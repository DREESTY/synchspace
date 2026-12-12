import { Node } from '@tiptap/core';

/**
 * Attachment nodes (Phase 4 M7). The document stores only an attachment's id and how to show it;
 * never a URL, a file name or file contents. Each viewer resolves the id through the API, which
 * checks their access to *this* page and returns a short-lived link, so:
 * - no image is ever loaded from an address written into the document (no tracking pixels, no
 *   hotlinking, nothing a modified client could point elsewhere);
 * - pasted HTML images (`<img src=…>`) are not turned into image nodes at all;
 * - an id from another page or workspace shows as unavailable (the API answers 404).
 *
 * Every attribute is checked again when rendered, because content from other clients arrives
 * through Yjs without being parsed (server-side schema validation is M8).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const IMAGE_WIDTHS = [25, 50, 75, 100] as const;
export type ImageWidth = (typeof IMAGE_WIDTHS)[number];
export const IMAGE_ALIGNMENTS = ['left', 'center', 'right'] as const;
export type ImageAlign = (typeof IMAGE_ALIGNMENTS)[number];
export const MAX_ALT_LENGTH = 500;

/** The id if it is a UUID, else null. */
export function attachmentIdOf(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

export function imageWidthOf(value: unknown): ImageWidth {
  const n = typeof value === 'string' ? Number(value) : value;
  return IMAGE_WIDTHS.includes(n as ImageWidth) ? (n as ImageWidth) : 100;
}

export function imageAlignOf(value: unknown): ImageAlign {
  return IMAGE_ALIGNMENTS.includes(value as ImageAlign) ? (value as ImageAlign) : 'center';
}

/** Plain text, without control characters, at most MAX_ALT_LENGTH characters. */
export function altTextOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  return (
    value
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, MAX_ALT_LENGTH)
  );
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    attachmentImage: {
      /** Inserts an uploaded image at `pos` (or the selection). */
      insertAttachmentImage: (
        attrs: { attachmentId: string; alt?: string },
        pos?: number,
      ) => ReturnType;
    };
    fileAttachment: {
      /** Inserts an uploaded file's card at `pos` (or the selection). */
      insertFileAttachment: (attrs: { attachmentId: string }, pos?: number) => ReturnType;
    };
  }
}

/** An uploaded image (PNG, JPEG, WebP): a block with width (25–100 %), alignment and alt text. */
export const AttachmentImage = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      attachmentId: {
        default: null,
        parseHTML: (el: HTMLElement) => attachmentIdOf(el.getAttribute('data-attachment-id')),
        renderHTML: (a: Record<string, unknown>) => {
          const id = attachmentIdOf(a.attachmentId);
          return id ? { 'data-attachment-id': id } : {};
        },
      },
      alt: {
        default: '',
        parseHTML: (el: HTMLElement) => altTextOf(el.getAttribute('data-alt')),
        renderHTML: (a: Record<string, unknown>) => {
          const alt = altTextOf(a.alt);
          return alt ? { 'data-alt': alt } : {};
        },
      },
      width: {
        default: 100,
        parseHTML: (el: HTMLElement) => imageWidthOf(el.getAttribute('data-width')),
        renderHTML: (a: Record<string, unknown>) => ({
          'data-width': String(imageWidthOf(a.width)),
        }),
      },
      align: {
        default: 'center',
        parseHTML: (el: HTMLElement) => imageAlignOf(el.getAttribute('data-align')),
        renderHTML: (a: Record<string, unknown>) => ({ 'data-align': imageAlignOf(a.align) }),
      },
    };
  },

  // Only our own serialised form: an external <img src> is never turned into an image node.
  parseHTML() {
    return [{ tag: 'figure[data-type="image"][data-attachment-id]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['figure', { 'data-type': 'image', ...HTMLAttributes }];
  },

  addCommands() {
    return {
      insertAttachmentImage:
        (attrs, pos) =>
        ({ commands }) => {
          const id = attachmentIdOf(attrs.attachmentId);
          if (!id) return false;
          const node = { type: this.name, attrs: { attachmentId: id, alt: altTextOf(attrs.alt) } };
          return pos === undefined
            ? commands.insertContent(node)
            : commands.insertContentAt(pos, node);
        },
    };
  },
});

/** An uploaded PDF, shown as a card (name, size, open, download): never embedded in the page. */
export const FileAttachment = Node.create({
  name: 'fileAttachment',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      attachmentId: {
        default: null,
        parseHTML: (el: HTMLElement) => attachmentIdOf(el.getAttribute('data-attachment-id')),
        renderHTML: (a: Record<string, unknown>) => {
          const id = attachmentIdOf(a.attachmentId);
          return id ? { 'data-attachment-id': id } : {};
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="file-attachment"][data-attachment-id]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { 'data-type': 'file-attachment', ...HTMLAttributes }];
  },

  addCommands() {
    return {
      insertFileAttachment:
        (attrs, pos) =>
        ({ commands }) => {
          const id = attachmentIdOf(attrs.attachmentId);
          if (!id) return false;
          const node = { type: this.name, attrs: { attachmentId: id } };
          return pos === undefined
            ? commands.insertContent(node)
            : commands.insertContentAt(pos, node);
        },
    };
  },
});
