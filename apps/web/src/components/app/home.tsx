'use client';

import { LayoutGrid, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { PageSkeleton } from '@/components/workspace/workspace-gate';
import { useAuth } from '@/lib/auth/auth-context';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { useMyInvitations, useWorkspaces } from '@/lib/workspaces/hooks';
import { InvitationItem } from './notifications';

/**
 * /app: reopens the last-used workspace (or the first one). With no workspaces, shows pending
 * invitations and the way to create one.
 */
export function AppHome() {
  const { user } = useAuth();
  const router = useRouter();
  const { data, error, isPending, refetch, isRefetching } = useWorkspaces();
  const invites = useMyInvitations();
  const target =
    data?.items.find((w) => w.id === data.lastWorkspaceId) ?? data?.items[0] ?? undefined;

  useEffect(() => {
    if (target) router.replace(`/w/${target.slug}`);
  }, [target, router]);

  if (isPending || target) return <PageSkeleton />;
  if (error) {
    return (
      <Alert tone="error" title="We couldn't load your workspaces">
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
  const first = user?.fullName.split(/\s+/)[0] ?? 'there';
  const pending = invites.data?.items ?? [];
  return (
    <div className="mx-auto max-w-2xl space-y-6 pt-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Welcome, {first}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Workspaces hold your team&apos;s members and, soon, documents and projects.
        </p>
      </div>
      {pending.length > 0 && (
        <Card className="overflow-hidden">
          <h2 className="border-b border-border px-4 py-3 text-sm font-semibold">
            Invitations waiting for you
          </h2>
          <div className="divide-y divide-border">
            {pending.map((inv) => (
              <InvitationItem key={inv.id} inv={inv} />
            ))}
          </div>
        </Card>
      )}
      <EmptyState
        icon={LayoutGrid}
        title="You're not in any workspace yet"
        action={
          <Link href="/app/new" className={buttonVariants()}>
            <Plus aria-hidden="true" /> Create a workspace
          </Link>
        }
      >
        Create one for your team, or accept an invitation from a colleague.
      </EmptyState>
    </div>
  );
}
