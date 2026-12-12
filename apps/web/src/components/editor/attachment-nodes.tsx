'use client';

import type { AnyExtension, Editor } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from '@tiptap/y-tiptap';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Download,
  ExternalLink,
  FileText,
  ImageOff,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import {
  AttachmentImage,
  documentExtensions,
  FileAttachment,
  IMAGE_WIDTHS,
  MAX_ALT_LENGTH,
  altTextOf,
  attachmentIdOf,
  imageAlignOf,
  imageWidthOf,
  type ImageAlign,
} from '@syncspace/shared/editor';
import { useOptionalAttachments } from '@/components/attachments/attachments-context';
import { useToast } from '@/components/ui/toast';
import type { AttachmentView } from '@/lib/api/types';
import { attachmentErrorMessage } from '@/lib/attachments/errors';
import { formatBytes } from '@/lib/attachments/files';
import { openAttachment, useAttachment, useAttachmentLink } from '@/lib/attachments/hooks';
import { cn } from '@/lib/cn';

/** The shared attachment nodes, shown with React views (the schema and its checks stay shared). */
export const EditorImage = AttachmentImage.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ImageView);
  },
});

export const EditorFileAttachment = FileAttachment.extend({
  addNodeView() {
    return ReactNodeViewRenderer(FileView);
  },
});

/** The shared schema with the attachment nodes swapped for their React-view versions. */
export function editorDocumentExtensions(): AnyExtension[] {
  return documentExtensions().map((e) =>
    e.name === EditorImage.name
      ? EditorImage
      : e.name === EditorFileAttachment.name
        ? EditorFileAttachment
        : e,
  );
}

const WIDTH_CLASS: Record<number, string> = {
  25: 'w-1/4',
  50: 'w-1/2',
  75: 'w-3/4',
  100: 'w-full',
};
const ALIGN_CLASS: Record<ImageAlign, string> = {
  left: 'mr-auto',
  center: 'mx-auto',
  right: 'ml-auto',
};

function ImageView({ node, selected, editor, updateAttributes, deleteNode }: NodeViewProps) {
  const ctx = useOptionalAttachments();
  const id = attachmentIdOf(node.attrs.attachmentId);
  const alt = altTextOf(node.attrs.alt);
  const width = imageWidthOf(node.attrs.width);
  const align = imageAlignOf(node.attrs.align);
  const link = useAttachmentLink(ctx?.workspaceId ?? '', ctx?.documentId ?? '', ctx ? id : null);
  const [broken, setBroken] = useState(false);
  const editable = editor.isEditable;

  const unavailable = !ctx || !id || link.isError || broken;
  return (
    <NodeViewWrapper
      as="figure"
      data-type="image"
      className={cn('ss-attachment-image my-4', WIDTH_CLASS[width], ALIGN_CLASS[align])}
    >
      <div
        className={cn(
          'relative overflow-hidden rounded-lg',
          selected && editable && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
        )}
        data-drag-handle
      >
        {unavailable ? (
          <div
            role="img"
            aria-label={alt ? `${alt} (image unavailable)` : 'Image unavailable'}
            className="flex min-h-32 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 p-6 text-center text-sm text-muted-foreground"
          >
            <ImageOff className="size-6" aria-hidden="true" />
            <span>This image was deleted, or you can&apos;t view it.</span>
          </div>
        ) : link.data ? (
          // eslint-disable-next-line @next/next/no-img-element -- a short-lived signed URL, not optimisable
          <img
            src={link.data.url}
            alt={alt}
            draggable={false}
            referrerPolicy="no-referrer"
            className="block h-auto w-full bg-muted/30"
            onError={() => {
              // An expired link: ask for a fresh one once; a second failure means it's gone.
              if (!link.isRefetching && link.dataUpdatedAt < Date.now() - 5000) void link.refetch();
              else setBroken(true);
            }}
          />
        ) : (
          <div
            aria-label="Loading image"
            role="img"
            className="aspect-video w-full animate-pulse rounded-lg bg-muted"
          />
        )}
      </div>
      {selected && editable && (
        <ImageControls
          alt={alt}
          width={width}
          align={align}
          onChange={updateAttributes}
          onRemove={deleteNode}
        />
      )}
    </NodeViewWrapper>
  );
}

/** Size, alignment, alt text and removal for the selected image (keyboard reachable). */
function ImageControls({
  alt,
  width,
  align,
  onChange,
  onRemove,
}: {
  alt: string;
  width: number;
  align: ImageAlign;
  onChange: (attrs: Record<string, unknown>) => void;
  onRemove: () => void;
}) {
  const [draft, setDraft] = useState(alt);
  const btn =
    'flex h-7 min-w-7 items-center justify-center rounded px-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-primary/10 aria-pressed:text-primary';
  return (
    <div
      role="group"
      aria-label="Image options"
      contentEditable={false}
      className="mt-2 flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background p-1 shadow-sm"
    >
      <span className="px-1 text-xs text-muted-foreground">Size</span>
      {IMAGE_WIDTHS.map((w) => (
        <button
          key={w}
          type="button"
          className={btn}
          aria-pressed={width === w}
          aria-label={`${w}% width`}
          onClick={() => onChange({ width: w })}
        >
          {w}%
        </button>
      ))}
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
      {(
        [
          ['left', 'Align left', AlignLeft],
          ['center', 'Center', AlignCenter],
          ['right', 'Align right', AlignRight],
        ] as const
      ).map(([value, label, Icon]) => (
        <button
          key={value}
          type="button"
          className={btn}
          aria-pressed={align === value}
          aria-label={label}
          onClick={() => onChange({ align: value })}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </button>
      ))}
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
      <form
        className="flex min-w-0 flex-1 items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          onChange({ alt: altTextOf(draft) });
        }}
      >
        <label className="sr-only" htmlFor="ss-image-alt">
          Alt text
        </label>
        <input
          id="ss-image-alt"
          value={draft}
          maxLength={MAX_ALT_LENGTH}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => draft !== alt && onChange({ alt: altTextOf(draft) })}
          placeholder="Describe the image (alt text)"
          className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </form>
      <button type="button" className={btn} aria-label="Remove image from page" onClick={onRemove}>
        <Trash2 className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

function FileView({ node, selected, editor }: NodeViewProps) {
  const ctx = useOptionalAttachments();
  const id = attachmentIdOf(node.attrs.attachmentId);
  const meta = useAttachment(ctx?.workspaceId ?? '', ctx?.documentId ?? '', ctx ? id : null);
  return (
    <NodeViewWrapper data-type="file-attachment" className="my-4" data-drag-handle>
      <FileCard
        attachment={meta.data}
        loading={meta.isPending && !!id && !!ctx}
        unavailable={!ctx || !id || meta.isError}
        selected={selected && editor.isEditable}
        workspaceId={ctx?.workspaceId ?? ''}
        documentId={ctx?.documentId ?? ''}
      />
    </NodeViewWrapper>
  );
}

/** A PDF as a card: name, size, Open (new tab, storage origin) and Download. Never embedded. */
export function FileCard({
  attachment,
  loading,
  unavailable,
  selected,
  workspaceId,
  documentId,
}: {
  attachment: AttachmentView | undefined;
  loading: boolean;
  unavailable: boolean;
  selected?: boolean;
  workspaceId: string;
  documentId: string;
}) {
  const { toast } = useToast();
  const act = (mode: 'open' | 'download') => {
    if (!attachment) return;
    openAttachment(workspaceId, documentId, attachment.id, mode).catch((e: unknown) =>
      toast({
        tone: 'error',
        title: "Couldn't open the file",
        description: attachmentErrorMessage(e),
      }),
    );
  };
  const action =
    'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  return (
    <div
      contentEditable={false}
      className={cn(
        'flex items-center gap-3 rounded-lg border border-border bg-card p-3',
        selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
      )}
    >
      <span
        className={cn(
          'flex size-10 shrink-0 items-center justify-center rounded-md',
          unavailable ? 'bg-muted text-muted-foreground' : 'bg-danger/10 text-danger',
        )}
        aria-hidden="true"
      >
        <FileText className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        {unavailable ? (
          <>
            <p className="text-sm font-medium text-muted-foreground">File unavailable</p>
            <p className="text-xs text-muted-foreground">
              It was deleted, or you can&apos;t view it.
            </p>
          </>
        ) : loading || !attachment ? (
          <>
            <span className="block h-4 w-40 animate-pulse rounded bg-muted" />
            <span className="mt-1 block h-3 w-16 animate-pulse rounded bg-muted" />
          </>
        ) : (
          <>
            <p className="truncate text-sm font-medium" title={attachment.filename}>
              {attachment.filename}
            </p>
            <p className="text-xs text-muted-foreground">
              PDF · {formatBytes(attachment.sizeBytes)}
            </p>
          </>
        )}
      </div>
      {!unavailable && attachment && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className={action}
            onClick={() => act('open')}
            aria-label={`Open ${attachment.filename} in a new tab`}
          >
            <ExternalLink className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Open</span>
          </button>
          <button
            type="button"
            className={action}
            onClick={() => act('download')}
            aria-label={`Download ${attachment.filename}`}
          >
            <Download className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Download</span>
          </button>
        </div>
      )}
    </div>
  );
}

// ---- inserting uploads ---------------------------------------------------------------------------

/**
 * Remembers a place in the page while a file uploads, as a Yjs relative position (like a collaborator's
 * cursor), so it stays at the same spot whatever others type meanwhile. Falls back to the selection.
 */
export function rememberPosition(editor: Editor, pos: number): () => number {
  const y = ySyncPluginKey.getState(editor.state);
  if (!y?.binding) return () => editor.state.selection.to;
  try {
    const rel = absolutePositionToRelativePosition(pos, y.type, y.binding.mapping);
    return () => {
      const now = ySyncPluginKey.getState(editor.state);
      const abs =
        now?.binding &&
        relativePositionToAbsolutePosition(now.doc, now.type, rel, now.binding.mapping);
      return typeof abs === 'number' ? abs : editor.state.selection.to;
    };
  } catch {
    return () => editor.state.selection.to;
  }
}

/**
 * Inserts an uploaded file at `at()`: an image node, or a card for a PDF. Nothing is written to the
 * page before the server accepted the file, so a failed upload can't leave anything in it. Skipped
 * if the editor is gone or read-only by then (the file is still in the page's Files).
 */
export function insertUploaded(
  editor: Editor,
  attachment: AttachmentView,
  at: () => number,
): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const pos = Math.min(Math.max(0, at()), editor.state.doc.content.size);
  const chain = editor.chain();
  const ok =
    attachment.kind === 'IMAGE'
      ? chain.insertAttachmentImage({ attachmentId: attachment.id }, pos).run()
      : chain.insertFileAttachment({ attachmentId: attachment.id }, pos).run();
  return ok;
}
