'use client';

import * as P from '@radix-ui/react-popover';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell, Inbox } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { WorkspaceAvatar } from '@/components/workspace/avatars';
import type { MyInvitation } from '@/lib/api/types';
import { invitationApi } from '@/lib/workspaces/api';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, useMyInvitations } from '@/lib/workspaces/hooks';
import { relativeTime, ROLE_LABEL } from '@/lib/workspaces/model';

/** Pending invitations to my verified address (GET /me/invitations), the only notifications so far. */
export function useRespondToInvitation() {
  const qc = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ inv, accept }: { inv: MyInvitation; accept: boolean }) =>
      accept ? invitationApi.acceptMine(inv.id) : invitationApi.rejectMine(inv.id).then(() => null),
    onSuccess: (res, { inv }) => {
      void qc.invalidateQueries({ queryKey: keys.myInvitations });
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      if (res) {
        toast({ title: `You joined ${inv.workspace.name}` });
        router.push(`/w/${res.slug}`);
      } else {
        toast({ tone: 'info', title: 'Invitation declined' });
      }
    },
    onError: (err) => {
      void qc.invalidateQueries({ queryKey: keys.myInvitations });
      toast({
        tone: 'error',
        title: "Couldn't respond to the invitation",
        description: workspaceErrorMessage(err),
      });
    },
  });
}

export function InvitationItem({ inv, onDone }: { inv: MyInvitation; onDone?: () => void }) {
  const respond = useRespondToInvitation();
  const busy = respond.isPending && respond.variables?.inv.id === inv.id;
  return (
    <div className="flex gap-3 px-3 py-3">
      <WorkspaceAvatar
        name={inv.workspace.name}
        avatarUrl={inv.workspace.avatarUrl}
        iconEmoji={inv.workspace.iconEmoji}
        iconColor={inv.workspace.iconColor}
        size="md"
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          <span className="font-medium">{inv.inviterName ?? 'Someone'}</span> invited you to{' '}
          <span className="font-medium">{inv.workspace.name}</span> as{' '}
          {ROLE_LABEL[inv.role].toLowerCase()}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Expires {relativeTime(inv.expiresAt)}
        </p>
        <div className="mt-2 flex gap-2">
          <ServerButton
            size="sm"
            loading={busy && respond.variables?.accept === true}
            disabled={busy}
            onClick={() => respond.mutate({ inv, accept: true }, { onSuccess: () => onDone?.() })}
          >
            Accept
          </ServerButton>
          <ServerButton
            size="sm"
            variant="secondary"
            loading={busy && respond.variables?.accept === false}
            disabled={busy}
            onClick={() => respond.mutate({ inv, accept: false })}
          >
            Decline
          </ServerButton>
        </div>
      </div>
    </div>
  );
}

export function Notifications() {
  const { data, isPending, isError, refetch } = useMyInvitations();
  const [open, setOpen] = useState(false);
  const count = data?.items.length ?? 0;
  return (
    <P.Root open={open} onOpenChange={setOpen}>
      <P.Trigger
        className="relative flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
        aria-label={count ? `Notifications, ${count} pending` : 'Notifications'}
      >
        <Bell className="size-4" aria-hidden="true" />
        {count > 0 && (
          <span
            className="absolute right-1 top-1 flex size-3.5 items-center justify-center rounded-full bg-primary text-[9px] font-semibold text-primary-foreground"
            aria-hidden="true"
          >
            {count > 9 ? '9+' : count}
          </span>
        )}
      </P.Trigger>
      <P.Portal>
        <P.Content
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="animate-menu shadow-elevated z-50 w-[min(22rem,calc(100vw-1rem))] rounded-lg border border-border bg-surface"
        >
          <div className="border-b border-border px-3 py-2.5">
            <h2 className="text-sm font-semibold">Notifications</h2>
          </div>
          <div className="max-h-96 divide-y divide-border overflow-y-auto">
            {isPending ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground" role="status">
                Loading…
              </p>
            ) : isError ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                Couldn&apos;t load notifications.{' '}
                <button
                  type="button"
                  className="font-medium text-primary hover:underline"
                  onClick={() => refetch()}
                >
                  Retry
                </button>
              </p>
            ) : count === 0 ? (
              <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
                <Inbox className="size-5 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm font-medium">You&apos;re all caught up</p>
                <p className="text-xs text-muted-foreground">
                  Workspace invitations will show up here.
                </p>
              </div>
            ) : (
              data.items.map((inv) => (
                <InvitationItem key={inv.id} inv={inv} onDone={() => setOpen(false)} />
              ))
            )}
          </div>
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
