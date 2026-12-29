'use client';

import { ArrowUpToLine, ChevronRight, LayoutTemplate } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import type { DocumentSummary, WorkspaceDetail } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { documentErrorMessage } from '@/lib/documents/errors';
import {
  newDocumentId,
  type PageSource,
  useChildren,
  useCreateDocument,
  useSaveAsTemplate,
  useTemplates,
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

/**
 * Creates a page (at the top level or under `parentId`), blank or from a template or as a copy of
 * a page (M8), and opens it. The server copies the content when the page is first opened.
 */
export function useCreatePage(ws: WorkspaceDetail) {
  const create = useCreateDocument(ws.id);
  const router = useRouter();
  const { toast } = useToast();
  return {
    pending: create.isPending,
    create: (parentId: string | null, source?: PageSource, onDone?: () => void) => {
      create.mutate(
        { id: newDocumentId(), ...(parentId ? { parentId } : {}), ...(source ? { source } : {}) },
        {
          onSuccess: (doc) => {
            onDone?.();
            router.push(pageHref(ws, doc.id));
          },
          onError: (e) =>
            toast({
              tone: 'error',
              title:
                source && 'duplicateOf' in source
                  ? "Couldn't duplicate the page"
                  : "Couldn't create the page",
              description: documentErrorMessage(e),
            }),
        },
      );
    },
  };
}

// ---- templates (M8) ----------------------------------------------------------------------------

/**
 * "New page from a template": the built-in templates and the workspace's own (those you can read),
 * or a blank page. Creates the page at the top level or under `parentId`, then opens it.
 */
export function TemplatePickerDialog({
  ws,
  parentId,
  open,
  onOpenChange,
}: {
  ws: WorkspaceDetail;
  parentId: string | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const templates = useTemplates(ws.id, open);
  const create = useCreatePage(ws);
  const [chosen, setChosen] = useState<string | null>(null);
  const pick = (key: string, source?: PageSource) => {
    setChosen(key);
    create.create(parentId, source, () => onOpenChange(false));
  };
  const workspace = templates.data?.workspace ?? [];
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      busy={create.pending}
      title={parentId ? 'New sub-page from a template' : 'New page from a template'}
      description="The new page starts with a copy of the template. Changing it later doesn't change the template."
      className="max-w-xl"
    >
      {templates.error ? (
        <Alert tone="error">{documentErrorMessage(templates.error)}</Alert>
      ) : templates.isPending ? (
        <LoadingRegion label="Loading templates">
          <Skeleton className="h-40" />
        </LoadingRegion>
      ) : (
        <div className="space-y-4">
          <TemplateGroup label="Built in">
            <TemplateOption
              title="Blank page"
              description="Start from nothing."
              busy={create.pending && chosen === 'blank'}
              disabled={create.pending}
              onChoose={() => pick('blank')}
            />
            {templates.data!.builtIn.map((t) => (
              <TemplateOption
                key={t.key}
                title={t.title}
                description={t.description}
                busy={create.pending && chosen === t.key}
                disabled={create.pending}
                onChoose={() => pick(t.key, { templateKey: t.key })}
              />
            ))}
          </TemplateGroup>
          <TemplateGroup label="This workspace">
            {workspace.length === 0 ? (
              <p className="px-1 text-sm text-muted-foreground">
                No workspace templates yet. Use “Save as template” on any page.
              </p>
            ) : (
              workspace.map((t) => (
                <TemplateOption
                  key={t.id}
                  title={untitled(t.title)}
                  description={
                    t.visibility === 'PRIVATE' ? 'Private template' : 'Workspace template'
                  }
                  icon={<DocIcon emoji={t.iconEmoji} />}
                  busy={create.pending && chosen === t.id}
                  disabled={create.pending}
                  onChoose={() => pick(t.id, { templateId: t.id })}
                />
              ))
            )}
          </TemplateGroup>
        </div>
      )}
    </Dialog>
  );
}

function TemplateGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{label}</h3>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">{children}</ul>
    </section>
  );
}

function TemplateOption({
  title,
  description,
  icon,
  busy,
  disabled,
  onChoose,
}: {
  title: string;
  description: string;
  icon?: ReactNode;
  busy: boolean;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onChoose}
        disabled={disabled}
        aria-busy={busy}
        className="flex h-full w-full items-start gap-2 rounded-lg border border-border bg-surface p-3 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      >
        {icon ?? (
          <LayoutTemplate className="mt-0.5 size-4 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          <span className="block text-xs text-muted-foreground">{description}</span>
        </span>
      </button>
    </li>
  );
}

/** "Save as template": a new workspace template with a copy of the page (the page is unchanged). */
export function SaveAsTemplateDialog({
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
  const save = useSaveAsTemplate(ws.id);
  const { toast } = useToast();
  const [title, setTitle] = useState(page.title);
  // Chosen once per dialog: a retry re-sends it and gets the same template.
  const [id, setId] = useState(newDocumentId);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setTitle(page.title);
          setId(newDocumentId());
        }
        save.reset();
        onOpenChange(o);
      }}
      busy={save.isPending}
      title="Save as template"
      description={
        page.visibility === 'PRIVATE'
          ? 'The template gets a copy of this page and its files. It is private, like the page.'
          : 'The template gets a copy of this page and its files. Everyone in the workspace can use it.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            Cancel
          </Button>
          <ServerButton type="submit" form="save-template" loading={save.isPending}>
            Save template
          </ServerButton>
        </>
      }
    >
      <form
        id="save-template"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(
            { pageId: page.id, id, title: title.trim() },
            {
              onSuccess: () => {
                onOpenChange(false);
                toast({
                  tone: 'success',
                  title: 'Saved as a template',
                  description: 'Find it under New page from a template, or in Templates.',
                });
              },
            },
          );
        }}
      >
        {save.error && <Alert tone="error">{documentErrorMessage(save.error)}</Alert>}
        <Field label="Template name">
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
          <ServerButton type="submit" form="rename-page" loading={update.isPending}>
            Save
          </ServerButton>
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
          <ServerButton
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
          </ServerButton>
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
