'use client';

import { ArrowUpToLine, ChevronRight } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import type { DocumentSummary, WorkspaceDetail } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { documentErrorMessage } from '@/lib/documents/errors';
import {
  newDocumentId,
  useChildren,
  useCreateDocument,
  useTrashDocument,
  useUpdateDocument,
} from '@/lib/documents/hooks';
import { canCreateTopLevel, canEdit, useMovePage } from '@/lib/documents/tree';
import { DocIcon, untitled } from './doc-icon';

export const pageHref = (ws: WorkspaceDetail, id: string) => `/w/${ws.slug}/d/${id}`;

/** The page fields every action needs (a tree item or a loaded page). */
export type PageRef = Pick<
  DocumentSummary,
  'id' | 'title' | 'version' | 'access' | 'ownerId' | 'visibility'
> &
  Partial<Pick<DocumentSummary, 'parentId' | 'iconEmoji' | 'hasChildren' | 'updatedAt'>>;

export function asSummary(p: PageRef): DocumentSummary {
  return {
    hasChildren: false,
    updatedAt: new Date().toISOString(),
    ...p,
  } as DocumentSummary;
}

// ---- create ------------------------------------------------------------------------------------

/** Creates a page (at the top level or under `parentId`) and opens it. */
export function useCreatePage(ws: WorkspaceDetail) {
  const create = useCreateDocument(ws.id);
  const router = useRouter();
  const { toast } = useToast();
  return {
    pending: create.isPending,
    create: (parentId: string | null) => {
      create.mutate(
        { id: newDocumentId(), ...(parentId ? { parentId } : {}) },
        {
          onSuccess: (doc) => router.push(pageHref(ws, doc.id)),
          onError: (e) =>
            toast({
              tone: 'error',
              title: "Couldn't create the page",
              description: documentErrorMessage(e),
            }),
        },
      );
    },
  };
}

// ---- rename ------------------------------------------------------------------------------------

export function RenameDialog({
  ws,
  page,
  open,
  onOpenChange,
}: {
  ws: WorkspaceDetail;
  page: PageRef;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const update = useUpdateDocument(ws.id);
  const [title, setTitle] = useState(page.title);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) setTitle(page.title);
        update.reset();
        onOpenChange(o);
      }}
      busy={update.isPending}
      title="Rename page"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={update.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="rename-page" loading={update.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id="rename-page"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          update.mutate(
            { id: page.id, title: title.trim(), version: page.version },
            { onSuccess: () => onOpenChange(false) },
          );
        }}
      >
        {update.error && <Alert tone="error">{documentErrorMessage(update.error)}</Alert>}
        <Field label="Title">
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            autoFocus
          />
        </Field>
      </form>
    </Dialog>
  );
}

// ---- trash -------------------------------------------------------------------------------------

export function TrashDialog({
  ws,
  page,
  open,
  onOpenChange,
  onTrashed,
}: {
  ws: WorkspaceDetail;
  page: PageRef;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onTrashed?: () => void;
}) {
  const trash = useTrashDocument(ws.id);
  const { toast } = useToast();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => {
        trash.reset();
        onOpenChange(o);
      }}
      title={`Move “${untitled(page.title)}” to the trash?`}
      description={
        page.hasChildren
          ? 'Its sub-pages go to the trash with it. You can restore them for 30 days.'
          : 'You can restore it from the trash for 30 days.'
      }
      confirmLabel="Move to trash"
      busy={trash.isPending}
      error={trash.error ? documentErrorMessage(trash.error) : null}
      onConfirm={() =>
        trash.mutate(page.id, {
          onSuccess: () => {
            onOpenChange(false);
            toast({ tone: 'success', title: 'Moved to the trash' });
            onTrashed?.();
          },
        })
      }
    />
  );
}

// ---- move --------------------------------------------------------------------------------------

/**
 * "Move to…": the keyboard- and screen-reader-friendly alternative to drag and drop. Pick the top
 * level or a page you can edit (browsed lazily, like the sidebar); the page goes to the end there.
 */
export function MoveDialog({
  ws,
  page,
  open,
  onOpenChange,
}: {
  ws: WorkspaceDetail;
  page: PageRef;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const move = useMovePage(ws.id);
  const [target, setTarget] = useState<{ id: string | null; title: string } | null>(null);
  const topAllowed = canCreateTopLevel(ws.role);
  const current = page.parentId ?? null;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setTarget(null);
        move.reset();
        onOpenChange(o);
      }}
      busy={move.isPending}
      title={`Move “${untitled(page.title)}”`}
      description="Choose where it goes. It is placed after the pages already there."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={move.isPending}>
            Cancel
          </Button>
          <Button
            disabled={!target || target.id === current}
            loading={move.isPending}
            onClick={() =>
              target &&
              move.mutate(
                { doc: asSummary(page), parentId: target.id },
                { onSuccess: () => onOpenChange(false) },
              )
            }
          >
            Move here
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {move.error && <Alert tone="error">{documentErrorMessage(move.error)}</Alert>}
        <div
          role="radiogroup"
          aria-label="Destination"
          className="max-h-72 overflow-y-auto rounded-md border border-border p-1"
        >
          <Destination
            label="Top level"
            icon={<ArrowUpToLine className="size-4 text-muted-foreground" aria-hidden="true" />}
            selected={target?.id === null}
            disabled={!topAllowed || current === null}
            onSelect={() => setTarget({ id: null, title: 'Top level' })}
            depth={0}
          />
          <DestinationLevel
            ws={ws}
            parentId={null}
            moving={page.id}
            depth={0}
            target={target?.id}
            current={current}
            onSelect={setTarget}
          />
        </div>
      </div>
    </Dialog>
  );
}

function Destination({
  label,
  icon,
  selected,
  disabled,
  onSelect,
  depth,
  toggle,
}: {
  label: string;
  icon: React.ReactNode;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
  depth: number;
  toggle?: React.ReactNode;
}) {
  return (
    <div className="flex items-center" style={{ paddingLeft: depth * 16 }}>
      <span className="flex w-6 justify-center">{toggle}</span>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={disabled}
        onClick={onSelect}
        className={cn(
          'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm disabled:opacity-50',
          selected ? 'bg-primary/10 font-medium text-primary' : 'hover:bg-muted',
        )}
      >
        {icon}
        <span className="truncate">{label}</span>
      </button>
    </div>
  );
}

function DestinationLevel({
  ws,
  parentId,
  moving,
  depth,
  target,
  current,
  onSelect,
}: {
  ws: WorkspaceDetail;
  parentId: string | null;
  moving: string;
  depth: number;
  target: string | null | undefined;
  current: string | null;
  onSelect: (t: { id: string; title: string }) => void;
}) {
  const children = useChildren(ws.id, parentId);
  const list = children.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      {list
        .filter((d) => d.id !== moving) // not into itself (nor, therefore, its sub-pages)
        .map((d) => (
          <DestinationItem
            key={d.id}
            ws={ws}
            doc={d}
            moving={moving}
            depth={depth}
            target={target}
            current={current}
            onSelect={onSelect}
          />
        ))}
    </>
  );
}

function DestinationItem({
  ws,
  doc,
  moving,
  depth,
  target,
  current,
  onSelect,
}: {
  ws: WorkspaceDetail;
  doc: DocumentSummary;
  moving: string;
  depth: number;
  target: string | null | undefined;
  current: string | null;
  onSelect: (t: { id: string; title: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const title = untitled(doc.title);
  return (
    <>
      <Destination
        label={doc.id === current ? `${title} (current)` : title}
        icon={<DocIcon emoji={doc.iconEmoji} />}
        selected={target === doc.id}
        disabled={!canEdit(doc.access) || doc.id === current}
        onSelect={() => onSelect({ id: doc.id, title })}
        depth={depth + 1}
        toggle={
          doc.hasChildren ? (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-label={`${open ? 'Collapse' : 'Expand'} ${title}`}
              aria-expanded={open}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted"
            >
              <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
            </button>
          ) : undefined
        }
      />
      {open && (
        <DestinationLevel
          ws={ws}
          parentId={doc.id}
          moving={moving}
          depth={depth + 1}
          target={target}
          current={current}
          onSelect={onSelect}
        />
      )}
    </>
  );
}
