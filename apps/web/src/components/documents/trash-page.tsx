'use client';

import { RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { useCurrentWorkspace } from '@/components/workspace/workspace-gate';
import type { TrashItem } from '@/lib/api/types';
import { documentErrorMessage } from '@/lib/documents/errors';
import { usePurgeDocument, useRestoreDocument, useTrash } from '@/lib/documents/hooks';
import { daysLeft } from '@/lib/documents/tree';
import { formatDateTime } from '@/lib/workspaces/model';
import { DocIcon, PrivateMark, untitled } from './doc-icon';

/**
 * Pages you may restore (the API lists only those), newest first. A page trashed with its parent
 * is listed once, as the parent: restoring brings the batch back. Deleted for good after 30 days.
 */
export function TrashPage() {
  const ws = useCurrentWorkspace();
  const trash = useTrash(ws.id);
  const restore = useRestoreDocument(ws.id);
  const purge = usePurgeDocument(ws.id);
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<TrashItem | null>(null);
  const items = trash.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div>
      <PageHeader
        title="Trash"
        description="Pages stay here for 30 days, then they are deleted for good with their sub-pages."
      />
      {restore.error && (
        <Alert tone="error" className="mb-4">
          {documentErrorMessage(restore.error)}
        </Alert>
      )}
      {trash.isPending ? (
        <LoadingRegion label="Loading the trash">
          <Skeleton className="h-24" />
        </LoadingRegion>
      ) : trash.error ? (
        <Alert tone="error">{documentErrorMessage(trash.error)}</Alert>
      ) : items.length === 0 ? (
        <EmptyState icon={Trash2} title="The trash is empty">
          Pages you move to the trash appear here.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
          {items.map((t) => {
            const left = daysLeft(t.purgeAfter);
            return (
              <li
                key={t.id}
                className="flex flex-col gap-2 px-4 py-3 text-sm sm:flex-row sm:items-center"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <DocIcon emoji={t.iconEmoji} />
                  <span className="truncate font-medium">{untitled(t.title)}</span>
                  {t.visibility === 'PRIVATE' && <PrivateMark />}
                </div>
                <span className="text-xs text-muted-foreground">
                  Trashed {formatDateTime(t.deletedAt)}
                </span>
                <Badge tone={left <= 3 ? 'danger' : 'neutral'}>
                  {left === 0 ? 'Deleted today' : `${left} day${left === 1 ? '' : 's'} left`}
                </Badge>
                <div className="flex gap-2">
                  <ServerButton
                    variant="secondary"
                    size="sm"
                    aria-label={`Restore ${untitled(t.title)}`}
                    loading={restore.isPending && restore.variables === t.id}
                    onClick={() =>
                      restore.mutate(t.id, {
                        onSuccess: () => toast({ tone: 'success', title: 'Page restored' }),
                      })
                    }
                  >
                    <RotateCcw aria-hidden="true" /> Restore
                  </ServerButton>
                  <ServerButton
                    variant="ghost"
                    size="sm"
                    aria-label={`Delete ${untitled(t.title)} for good`}
                    onClick={() => setConfirm(t)}
                  >
                    <Trash2 aria-hidden="true" /> Delete
                  </ServerButton>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {trash.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          onClick={() => void trash.fetchNextPage()}
        >
          Show more
        </Button>
      )}
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(o) => {
          if (!o) setConfirm(null);
          purge.reset();
        }}
        title={`Delete “${untitled(confirm?.title)}” for good?`}
        description="It is deleted with its sub-pages and their content. This cannot be undone."
        confirmLabel="Delete for good"
        busy={purge.isPending}
        error={purge.error ? documentErrorMessage(purge.error) : null}
        onConfirm={() =>
          confirm &&
          purge.mutate(confirm.id, {
            onSuccess: () => {
              setConfirm(null);
              toast({ tone: 'success', title: 'Deleted for good' });
            },
          })
        }
      />
    </div>
  );
}
