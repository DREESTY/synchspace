'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArchiveRestore, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import type { WorkspaceSummary } from '@/lib/api/types';
import { workspaceApi } from '@/lib/workspaces/api';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, putWorkspace, useDeletedWorkspaces } from '@/lib/workspaces/hooks';
import { formatDate, formatDateTime, relativeTime } from '@/lib/workspaces/model';
import { WorkspaceAvatar } from './avatars';

/** Workspaces the caller owns and deleted, restorable until `purgeAfter` (30 days). */
export function DeletedWorkspaces() {
  const { data, isPending, error, refetch } = useDeletedWorkspaces();
  const qc = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  const restore = useMutation({
    mutationFn: (w: WorkspaceSummary) => workspaceApi.restore(w.id),
    onSuccess: (ws) => {
      putWorkspace(qc, ws);
      void qc.invalidateQueries({ queryKey: keys.workspaceList('DELETED') });
      toast({ title: `${ws.name} was restored` });
      router.push(`/w/${ws.slug}`);
    },
    onError: (err) => {
      toast({
        tone: 'error',
        title: "Couldn't restore the workspace",
        description: workspaceErrorMessage(err),
      });
      void refetch();
    },
  });
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Deleted workspaces"
        description="Workspaces you own and deleted. Restore one within 30 days of deleting it; after that it is purged permanently."
      />
      {isPending ? (
        <LoadingRegion label="Loading deleted workspaces">
          <Skeleton className="h-20 rounded-xl" />
        </LoadingRegion>
      ) : error ? (
        <Alert tone="error" title="We couldn't load deleted workspaces">
          <p>{workspaceErrorMessage(error)}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => refetch()}>
            Try again
          </Button>
        </Alert>
      ) : data.items.length === 0 ? (
        <EmptyState icon={Trash2} title="Nothing here">
          Workspaces you delete appear here for 30 days.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
          {data.items.map((w) => (
            <li key={w.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
              <WorkspaceAvatar
                name={w.name}
                avatarUrl={w.avatarUrl}
                iconEmoji={w.iconEmoji}
                iconColor={w.iconColor}
                className="opacity-70 grayscale"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{w.name}</p>
                <p className="text-xs text-muted-foreground">
                  Deleted {w.deletedAt ? formatDate(w.deletedAt) : ''}
                  {w.purgeAfter && (
                    <>
                      {' · '}
                      <time dateTime={w.purgeAfter} title={formatDateTime(w.purgeAfter)}>
                        purged {relativeTime(w.purgeAfter)}
                      </time>
                    </>
                  )}
                </p>
              </div>
              <ServerButton
                size="sm"
                variant="secondary"
                loading={restore.isPending && restore.variables?.id === w.id}
                disabled={restore.isPending}
                onClick={() => restore.mutate(w)}
              >
                <ArchiveRestore aria-hidden="true" /> Restore
              </ServerButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
