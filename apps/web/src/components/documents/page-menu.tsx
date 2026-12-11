'use client';

import {
  ArrowDown,
  ArrowUp,
  FilePlus,
  FolderInput,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import type { WorkspaceDetail } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { cn } from '@/lib/cn';
import { canDelete, canEdit } from '@/lib/documents/tree';
import { untitled } from './doc-icon';
import { MoveDialog, RenameDialog, TrashDialog, useCreatePage, type PageRef } from './page-dialogs';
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
}: {
  ws: WorkspaceDetail;
  page: PageRef;
  onMoveUp?: (() => void) | undefined;
  onMoveDown?: (() => void) | undefined;
  onTrashed?: () => void;
  triggerClassName?: string;
}) {
  const { user } = useAuth();
  const [dialog, setDialog] = useState<'rename' | 'move' | 'trash' | 'share' | null>(null);
  const create = useCreatePage(ws);
  const editable = canEdit(page.access);
  const deletable = canDelete(ws.role, page.ownerId, user?.id);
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
          {editable && (
            <MenuItem icon={<FilePlus />} onSelect={() => create.create(page.id)}>
              Add sub-page
            </MenuItem>
          )}
          {editable && (
            <MenuItem icon={<Pencil />} onSelect={() => setDialog('rename')}>
              Rename
            </MenuItem>
          )}
          {editable && (
            <MenuItem icon={<FolderInput />} onSelect={() => setDialog('move')}>
              Move to…
            </MenuItem>
          )}
          {editable && onMoveUp && (
            <MenuItem icon={<ArrowUp />} onSelect={onMoveUp}>
              Move up
            </MenuItem>
          )}
          {editable && onMoveDown && (
            <MenuItem icon={<ArrowDown />} onSelect={onMoveDown}>
              Move down
            </MenuItem>
          )}
          <MenuItem icon={<Share2 />} onSelect={() => setDialog('share')}>
            Share
          </MenuItem>
          {deletable && (
            <>
              <MenuSeparator />
              <MenuItem icon={<Trash2 />} tone="danger" onSelect={() => setDialog('trash')}>
                Move to trash
              </MenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
      {dialog === 'rename' && <RenameDialog ws={ws} page={page} open onOpenChange={close} />}
      {dialog === 'move' && <MoveDialog ws={ws} page={page} open onOpenChange={close} />}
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
