'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Mail, MoreHorizontal, RotateCw, Send, UserPlus, XCircle } from 'lucide-react';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Menu, MenuContent, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton, ServerMenuItem } from '@/components/ui/server-action';
import type { InvitableRole, Invitation, InvitationStatus } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { invitationApi } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, useInvitations } from '@/lib/workspaces/hooks';
import {
  can,
  formatDate,
  formatDateTime,
  INVITATION_STATUS_LABEL,
  relativeTime,
  ROLE_LABEL,
} from '@/lib/workspaces/model';
import { InviteDialog } from './invite-dialog';
import { NoAccess, useCurrentWorkspace } from './workspace-gate';

const STATUS_TONE: Record<
  InvitationStatus,
  'primary' | 'success' | 'neutral' | 'warning' | 'danger'
> = {
  PENDING: 'primary',
  ACCEPTED: 'success',
  REJECTED: 'neutral',
  REVOKED: 'danger',
  EXPIRED: 'warning',
};

const TABS: { value: InvitationStatus | ''; label: string }[] = [
  { value: 'PENDING', label: 'Pending' },
  { value: 'ACCEPTED', label: 'Accepted' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'REVOKED', label: 'Revoked' },
  { value: 'REJECTED', label: 'Declined' },
  { value: '', label: 'All' },
];

export function InvitationsPage() {
  const ws = useCurrentWorkspace();
  if (!can(ws, 'MANAGE_INVITATIONS')) return <NoPermission />;
  return <InvitationsList />;
}

function NoPermission() {
  return (
    <EmptyState icon={Mail} title="Only admins and the owner manage invitations" className="mt-8">
      Ask an admin if you&apos;d like someone to join this workspace.
    </EmptyState>
  );
}

function InvitationsList() {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [status, setStatus] = useState<InvitationStatus | ''>('PENDING');
  const list = useInvitations(ws.id, status);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<Invitation | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.invitations(ws.id) });
    void qc.invalidateQueries({ queryKey: keys.audit(ws.id) });
  };
  const fail = (title: string) => (err: unknown) => {
    toast({ tone: 'error', title, description: workspaceErrorMessage(err) });
    if (isCode(err, 'INVITATION_NOT_PENDING', 'RESEND_LIMIT_REACHED')) refresh();
  };

  const resend = useMutation({
    mutationFn: (inv: Invitation) => invitationApi.resend(ws.id, inv.id),
    onSuccess: (inv) => {
      toast({
        title: 'Invitation resent',
        description: `A new link was sent to ${inv.email}. The previous link no longer works.`,
      });
      refresh();
    },
    onError: fail("Couldn't resend the invitation"),
  });
  const again = useMutation({
    mutationFn: (inv: Invitation) =>
      invitationApi.create(ws.id, { email: inv.email, role: inv.role as InvitableRole }),
    onSuccess: (inv) => {
      toast({
        title: 'Invitation sent',
        description: `A new invitation was sent to ${inv.email}.`,
      });
      refresh();
    },
    onError: fail("Couldn't send the invitation"),
  });
  const revoke = useMutation({
    mutationFn: (inv: Invitation) => invitationApi.revoke(ws.id, inv.id),
    onSuccess: (_, inv) => {
      toast({
        title: 'Invitation revoked',
        description: `The link sent to ${inv.email} no longer works.`,
      });
      setRevokeTarget(null);
      refresh();
    },
    onError: (err) => {
      if (isCode(err, 'INVITATION_NOT_PENDING')) refresh();
    },
  });

  if (list.error && isCode(list.error, 'WORKSPACE_NOT_FOUND')) return <NoAccess />;
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const busyId =
    (resend.isPending && resend.variables?.id) || (again.isPending && again.variables?.id);

  return (
    <div>
      <PageHeader
        title="Invitations"
        description="Invitation links are single-use, tied to the invited address, and expire."
        actions={
          <ServerButton onClick={() => setInviteOpen(true)}>
            <UserPlus aria-hidden="true" /> Invite people
          </ServerButton>
        }
      />
      <div
        role="tablist"
        aria-label="Invitation status"
        className="mb-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-border"
      >
        {TABS.map((t) => (
          <button
            key={t.label}
            role="tab"
            type="button"
            aria-selected={status === t.value}
            onClick={() => setStatus(t.value)}
            className={cn(
              '-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
              status === t.value
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {list.isPending ? (
        <LoadingRegion label="Loading invitations">
          <div className="space-y-2">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-16 rounded-xl" />
            ))}
          </div>
        </LoadingRegion>
      ) : list.isError && items.length === 0 ? (
        <Alert tone="error" title="We couldn't load invitations">
          <p>{workspaceErrorMessage(list.error)}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => list.refetch()}>
            Try again
          </Button>
        </Alert>
      ) : items.length === 0 ? (
        <EmptyState
          icon={Mail}
          title={status === 'PENDING' ? 'No pending invitations' : 'Nothing here'}
          action={
            status === 'PENDING' ? (
              <ServerButton size="sm" onClick={() => setInviteOpen(true)}>
                <UserPlus aria-hidden="true" /> Invite people
              </ServerButton>
            ) : undefined
          }
        >
          {status === 'PENDING'
            ? 'Invite teammates by email to collaborate here.'
            : 'No invitations with this status.'}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-xs">
          {items.map((inv) => (
            <li
              key={inv.id}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{inv.email}</span>
                  <Badge tone={STATUS_TONE[inv.status]}>
                    {INVITATION_STATUS_LABEL[inv.status]}
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {ROLE_LABEL[inv.role]} · invited by {inv.invitedBy?.fullName ?? 'a former member'}{' '}
                  · <time dateTime={inv.createdAt}>{formatDate(inv.createdAt)}</time>
                  {inv.sendCount > 1 && ` · sent ${inv.sendCount} times`}
                </p>
              </div>
              <div className="flex items-center gap-3 sm:justify-end">
                <ExpiryText inv={inv} />
                {inv.canManage && inv.status === 'PENDING' ? (
                  <Menu>
                    <MenuTrigger
                      disabled={busyId === inv.id}
                      className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=open]:bg-muted"
                      aria-label={`Actions for the invitation to ${inv.email}`}
                    >
                      {busyId === inv.id ? (
                        <RotateCw className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <MoreHorizontal className="size-4" aria-hidden="true" />
                      )}
                    </MenuTrigger>
                    <MenuContent>
                      <ServerMenuItem icon={<Send />} onSelect={() => resend.mutate(inv)}>
                        Resend invitation
                      </ServerMenuItem>
                      <MenuSeparator />
                      <ServerMenuItem
                        tone="danger"
                        icon={<XCircle />}
                        onSelect={() => setRevokeTarget(inv)}
                      >
                        Revoke
                      </ServerMenuItem>
                    </MenuContent>
                  </Menu>
                ) : inv.canManage && inv.status === 'EXPIRED' ? (
                  <ServerButton
                    size="sm"
                    variant="secondary"
                    loading={busyId === inv.id}
                    onClick={() => again.mutate(inv)}
                  >
                    Invite again
                  </ServerButton>
                ) : (
                  <span className="size-8" aria-hidden="true" />
                )}
              </div>
            </li>
          ))}
          {list.hasNextPage && (
            <li className="p-2 text-center">
              <Button
                variant="ghost"
                size="sm"
                loading={list.isFetchingNextPage}
                onClick={() => list.fetchNextPage()}
              >
                Load more
              </Button>
            </li>
          )}
        </ul>
      )}

      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} />
      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(o) => {
          if (!o) {
            setRevokeTarget(null);
            revoke.reset();
          }
        }}
        title="Revoke this invitation?"
        description={`The link sent to ${revokeTarget?.email ?? ''} will stop working. You can invite them again later.`}
        confirmLabel="Revoke invitation"
        busy={revoke.isPending}
        error={revoke.error ? workspaceErrorMessage(revoke.error) : null}
        onConfirm={() => revokeTarget && revoke.mutate(revokeTarget)}
      />
    </div>
  );
}

function ExpiryText({ inv }: { inv: Invitation }) {
  const when = inv.respondedAt ?? inv.expiresAt;
  const text =
    inv.status === 'PENDING'
      ? `Expires ${relativeTime(inv.expiresAt)}`
      : inv.status === 'EXPIRED'
        ? `Expired ${relativeTime(inv.expiresAt)}`
        : inv.respondedAt
          ? `${INVITATION_STATUS_LABEL[inv.status]} ${relativeTime(inv.respondedAt)}`
          : null;
  if (!text) return null;
  return (
    <time
      dateTime={when}
      title={formatDateTime(when)}
      className="whitespace-nowrap text-xs text-muted-foreground"
    >
      {text}
    </time>
  );
}
