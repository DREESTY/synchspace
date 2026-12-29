'use client';

import {
  ArrowDown,
  ArrowUp,
  Copy,
  FilePlus,
  FolderInput,
  LayoutTemplate,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { Menu, MenuContent, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { ServerMenuItem } from '@/components/ui/server-action';
import type { WorkspaceDetail } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { cn } from '@/lib/cn';
import { canCreateTopLevel, canDelete, canEdit } from '@/lib/documents/tree';
import { untitled } from './doc-icon';
import {
  MoveDialog,
  RenameDialog,
  SaveAsTemplateDialog,
  TemplatePickerDialog,
  TrashDialog,
  useCreatePage,
  type PageRef,
} from './page-dialogs';
import { ShareDialog } from './share-dialog';

/**
 * Everything you can do to a page, in one menu (the tree's "…" and the page header). Items the API
 * would refuse are left out (lib/documents/tree.ts mirrors its rules); the API still decides.
 * `onMoveUp`/`onMoveDown` are the keyboard alternative to dragging among siblings.
 */
export function PageMenu({
  ws,
  page,
  onMoveUp,
  onMoveDown,
  onTrashed,
  triggerClassName,
  template = false,
}: {
  ws: WorkspaceDetail;
  page: PageRef;
  onMoveUp?: (() => void) | undefined;
  onMoveDown?: (() => void) | undefined;
  onTrashed?: () => void;
  triggerClassName?: string;
  /** A workspace template (M8): not in the tree, so no tree actions. */
  template?: boolean;
}) {
  const { user } = useAuth();
  const [dialog, setDialog] = useState<
    'rename' | 'move' | 'trash' | 'share' | 'template' | 'save-template' | null
  >(null);
  const create = useCreatePage(ws);
  const editable = canEdit(page.access);
  const inTree = !template;
  const deletable = canDelete(ws.role, page.ownerId, user?.id);
  // A duplicate goes next to the page: creating there needs EDIT on the parent (top level: the
  // role). Approximated here (a page you can edit usually sits under one you can); the API decides.
  const parentId = page.parentId ?? null;
  const duplicable = inTree && (parentId ? editable : canCreateTopLevel(ws.role));
  const title = untitled(page.title);
  const close = (o: boolean) => !o && setDialog(null);

  return (
    <>
      <Menu>
        <MenuTrigger
          aria-label={`Actions for ${title}`}
          className={cn(
            'flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            triggerClassName,
          )}
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </MenuTrigger>
        <MenuContent align="start">
          {editable && inTree && (
            <ServerMenuItem icon={<FilePlus />} onSelect={() => create.create(page.id)}>
              Add sub-page
            </ServerMenuItem>
          )}
          {editable && inTree && (
            <ServerMenuItem icon={<LayoutTemplate />} onSelect={() => setDialog('template')}>
              Add sub-page from template…
            </ServerMenuItem>
          )}
          {duplicable && (
            <ServerMenuItem
              icon={<Copy />}
              onSelect={() => create.create(parentId, { duplicateOf: page.id })}
            >
              Duplicate
            </ServerMenuItem>
          )}
          {inTree && canCreateTopLevel(ws.role) && (
            <ServerMenuItem icon={<LayoutTemplate />} onSelect={() => setDialog('save-template')}>
              Save as template…
            </ServerMenuItem>
          )}
          {editable && (
            <ServerMenuItem icon={<Pencil />} onSelect={() => setDialog('rename')}>
              Rename
            </ServerMenuItem>
          )}
          {editable && inTree && (
            <ServerMenuItem icon={<FolderInput />} onSelect={() => setDialog('move')}>
              Move to…
            </ServerMenuItem>
          )}
          {editable && inTree && onMoveUp && (
            <ServerMenuItem icon={<ArrowUp />} onSelect={onMoveUp}>
              Move up
            </ServerMenuItem>
          )}
          {editable && inTree && onMoveDown && (
            <ServerMenuItem icon={<ArrowDown />} onSelect={onMoveDown}>
              Move down
            </ServerMenuItem>
          )}
          <ServerMenuItem icon={<Share2 />} onSelect={() => setDialog('share')}>
            Share
          </ServerMenuItem>
          {deletable && (
            <>
              <MenuSeparator />
              <ServerMenuItem icon={<Trash2 />} tone="danger" onSelect={() => setDialog('trash')}>
                Move to trash
              </ServerMenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
      {dialog === 'rename' && <RenameDialog ws={ws} page={page} open onOpenChange={close} />}
      {dialog === 'move' && <MoveDialog ws={ws} page={page} open onOpenChange={close} />}
      {dialog === 'template' && (
        <TemplatePickerDialog ws={ws} parentId={page.id} open onOpenChange={close} />
      )}
      {dialog === 'save-template' && (
        <SaveAsTemplateDialog ws={ws} page={page} open onOpenChange={close} />
      )}
      {dialog === 'share' && (
        <ShareDialog ws={ws} documentId={page.id} title={title} open onOpenChange={close} />
      )}
      {dialog === 'trash' && (
        <TrashDialog
          ws={ws}
          page={page}
          open
          onOpenChange={close}
          {...(onTrashed ? { onTrashed } : {})}
        />
      )}
    </>
  );
}
