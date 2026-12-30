'use client';

import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, SearchX } from 'lucide-react';
import Link from 'next/link';
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/errors';
import type { WorkspaceDetail } from '@/lib/api/types';
import { requestRevalidation } from '@/lib/local/use-revalidation';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, useSwitchWorkspace, useWorkspace, useWorkspaces } from '@/lib/workspaces/hooks';

const WorkspaceContext = createContext<WorkspaceDetail | null>(null);

/** The workspace of the current /w/[slug] route (inside WorkspaceGate only). */
export function useCurrentWorkspace(): WorkspaceDetail {
  const ws = useContext(WorkspaceContext);
  if (!ws) throw new Error('useCurrentWorkspace must be used inside <WorkspaceGate>');
  return ws;
}

export function PageSkeleton() {
  return (
    <LoadingRegion label="Loading">
      <div className="space-y-6">
        <div className="flex items-center gap-4">
          <Skeleton className="size-12 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-4 w-72 max-w-full" />
          </div>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
        <Skeleton className="h-64" />
      </div>
    </LoadingRegion>
  );
}

export function NoAccess() {
  return (
    <EmptyState
      icon={SearchX}
      title="Workspace not available"
      className="mt-8"
      action={
        <Link href="/app" className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
          <ArrowLeft aria-hidden="true" /> Back to your workspaces
        </Link>
      }
    >
      It doesn&apos;t exist, was archived or deleted, or you&apos;re no longer a member.
    </EmptyState>
  );
}

/**
 * Loads the workspace in the URL and provides it to the pages below. Non-members get the same
 * "not available" answer as unknown slugs, matching the API's 404.
 */
export function WorkspaceGate({ slug, children }: { slug: string; children: ReactNode }) {
  const { data, error, isPending, refetch, isRefetching } = useWorkspace(slug);
  const list = useWorkspaces();
  // Not a member any more, or gone: so are this device's copies of its pages.
  const gone = error instanceof ApiError && error.status === 404;
  useEffect(() => {
    if (gone) requestRevalidation();
  }, [gone]);
  const switchTo = useSwitchWorkspace();
  const qc = useQueryClient();
  const recorded = useRef<string | null>(null);

  // Remember this as the last-used workspace (so /app reopens it), once per visit.
  useEffect(() => {
    if (!data || recorded.current === data.id || !list.data) return;
    recorded.current = data.id;
    if (list.data.lastWorkspaceId !== data.id) switchTo.mutate(data.id);
  }, [data, list.data, switchTo]);

  const notFound = error instanceof ApiError && error.status === 404;
  useEffect(() => {
    if (notFound) void qc.invalidateQueries({ queryKey: keys.workspaces });
  }, [notFound, qc]);

  if (isPending) return <PageSkeleton />;
  if (notFound) return <NoAccess />;
  if (error && !data) {
    return (
      <Alert tone="error" title="We couldn't load this workspace" className="mt-4">
        <p>{workspaceErrorMessage(error)}</p>
        <Button
          variant="secondary"
          size="sm"
          className="mt-3"
          loading={isRefetching}
          onClick={() => refetch()}
        >
          Try again
        </Button>
      </Alert>
    );
  }
  return <WorkspaceContext.Provider value={data!}>{children}</WorkspaceContext.Provider>;
}
