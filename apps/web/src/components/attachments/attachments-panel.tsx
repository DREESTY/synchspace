'use client';

import { Download, ExternalLink, FileText, Paperclip, Trash2, Upload } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { blockedProps, ServerButton } from '@/components/ui/server-action';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { AttachmentView } from '@/lib/api/types';
import { attachmentErrorMessage } from '@/lib/attachments/errors';
import { ACCEPT_ATTRIBUTE, formatBytes } from '@/lib/attachments/files';
import {
  openAttachment,
  useAttachmentLink,
  useAttachments,
  useDeleteAttachment,
  useStorageUsage,
} from '@/lib/attachments/hooks';
import { cn } from '@/lib/cn';
import { useServerReady } from '@/lib/net/connectivity';
import { formatDateTime } from '@/lib/workspaces/model';
import { useAttachmentsContext } from './attachments-context';

/**
 * The page's files: every image and PDF uploaded to it, whether or not it is still shown in the
 * text. Editors can upload (picker or drop) and delete; everyone who can read the page can open and
 * download. Deleting a file also makes it unavailable wherever the page shows it.
 */
export function AttachmentsPanel() {
  const { workspaceId: ws, documentId: doc, canEdit, uploadFiles } = useAttachmentsContext();
  const list = useAttachments(ws, doc);
  const usage = useStorageUsage(ws);
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [deleting, setDeleting] = useState<AttachmentView | null>(null);
  const remove = useDeleteAttachment(ws, doc);
  const { toast } = useToast();
  const items = list.data?.items ?? [];

  const onDrop = (e: DragEvent) => {
    if (!canEdit) return;
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length) uploadFiles(files);
  };

  return (
    <section
      aria-labelledby="files-heading"
      className={cn(
        'mt-12 rounded-xl border-t border-border pt-6 transition-colors',
        dragging && 'bg-primary/5 outline-dashed outline-2 outline-primary',
      )}
      onDragOver={(e) => {
        if (!canEdit || !Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 id="files-heading" className="text-sm font-medium text-muted-foreground">
          Files{items.length > 0 && ` (${items.length})`}
        </h2>
        {canEdit && (
          <>
            <ServerButton size="sm" variant="secondary" onClick={() => input.current?.click()}>
              <Upload aria-hidden="true" />
              Upload
            </ServerButton>
            <input
              ref={input}
              type="file"
              multiple
              accept={ACCEPT_ATTRIBUTE}
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              data-testid="files-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length) uploadFiles(files);
              }}
            />
          </>
        )}
      </div>

      {list.isPending ? (
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : list.isError ? (
        <p role="alert" className="text-sm text-danger">
          {attachmentErrorMessage(list.error)}
        </p>
      ) : items.length === 0 ? (
        <EmptyState icon={Paperclip} title="No files yet" className="py-8">
          {canEdit
            ? 'Drop images or PDFs here, paste them into the page, or use Upload. PNG, JPEG, WebP and PDF' +
              (usage.data ? `, up to ${formatBytes(usage.data.maxFileBytes)} each.` : '.')
            : 'Images and PDFs added to this page will be listed here.'}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Files">
          {items.map((a) => (
            <FileRow
              key={a.id}
              attachment={a}
              ws={ws}
              doc={doc}
              canDelete={canEdit}
              onDelete={() => setDeleting(a)}
              onError={(e) =>
                toast({
                  tone: 'error',
                  title: "Couldn't open the file",
                  description: attachmentErrorMessage(e),
                })
              }
            />
          ))}
        </ul>
      )}

      {canEdit && usage.data && (
        <p className="mt-2 text-xs text-muted-foreground">
          Workspace storage: {formatBytes(usage.data.usedBytes)} of{' '}
          {formatBytes(usage.data.quotaBytes)} used
        </p>
      )}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) {
            setDeleting(null);
            remove.reset();
          }
        }}
        title={`Delete ${deleting?.filename ?? 'this file'}?`}
        description="It's removed for everyone, and wherever this page shows it, it will appear as unavailable. This can't be undone."
        confirmLabel="Delete file"
        busy={remove.isPending}
        error={remove.error ? attachmentErrorMessage(remove.error) : null}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate(deleting.id, {
            onSuccess: () => {
              toast({ tone: 'success', title: 'File deleted' });
              setDeleting(null);
            },
          });
        }}
      />
    </section>
  );
}

function FileRow({
  attachment: a,
  ws,
  doc,
  canDelete,
  onDelete,
  onError,
}: {
  attachment: AttachmentView;
  ws: string;
  doc: string;
  canDelete: boolean;
  onDelete: () => void;
  onError: (e: unknown) => void;
}) {
  const image = a.kind === 'IMAGE';
  const ready = useServerReady();
  const blocked = ready ? {} : blockedProps;
  const act = (mode: 'open' | 'download') => openAttachment(ws, doc, a.id, mode).catch(onError);
  const icon =
    'inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-60 [&_svg]:size-4';
  return (
    <li className="flex items-center gap-3 px-3 py-2.5" data-testid="file-row">
      {image ? (
        <Thumbnail ws={ws} doc={doc} id={a.id} />
      ) : (
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-md bg-danger/10 text-danger"
        >
          <FileText className="size-5" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={a.filename}>
          {a.filename}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {image ? (a.mimeType.split('/')[1] ?? '').toUpperCase() : 'PDF'} ·{' '}
          {formatBytes(a.sizeBytes)}
          {a.width && a.height ? ` · ${a.width}×${a.height}` : ''} · {formatDateTime(a.createdAt)}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          className={icon}
          onClick={() => ready && void act('open')}
          aria-label={`Open ${a.filename} in a new tab`}
          title="Open"
          {...blocked}
        >
          <ExternalLink aria-hidden="true" />
        </button>
        <button
          type="button"
          className={icon}
          onClick={() => ready && void act('download')}
          aria-label={`Download ${a.filename}`}
          title="Download"
          {...blocked}
        >
          <Download aria-hidden="true" />
        </button>
        {canDelete && (
          <button
            type="button"
            className={cn(icon, 'hover:text-danger')}
            onClick={() => ready && onDelete()}
            aria-label={`Delete ${a.filename}`}
            title="Delete"
            {...blocked}
          >
            <Trash2 aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}

function Thumbnail({ ws, doc, id }: { ws: string; doc: string; id: string }) {
  const link = useAttachmentLink(ws, doc, id);
  return (
    <span className="block size-10 shrink-0 overflow-hidden rounded-md bg-muted">
      {link.data && (
        // eslint-disable-next-line @next/next/no-img-element -- a short-lived signed URL
        <img
          src={link.data.url}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          loading="lazy"
        />
      )}
    </span>
  );
}
