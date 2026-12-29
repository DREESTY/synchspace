'use client';

import {
  ArrowRight,
  CalendarDays,
  History,
  Mail,
  Settings,
  Shield,
  UserPlus,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ServerButton } from '@/components/ui/server-action';
import { cn } from '@/lib/cn';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { useAudit, useInvitations, useMembers } from '@/lib/workspaces/hooks';
import { can, formatDate, ROLE_DESCRIPTION, ROLE_LABEL } from '@/lib/workspaces/model';
import { ActivityLine } from './activity-item';
import { UserAvatar, WorkspaceAvatar } from './avatars';
import { InviteDialog } from './invite-dialog';
import { useCurrentWorkspace } from './workspace-gate';

function Stat({
  icon: Icon,
  label,
  children,
  href,
}: {
  icon: typeof Users;
  label: string;
  children: ReactNode;
  href?: string;
}) {
  const body = (
    <>
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Icon className="size-3.5" aria-hidden="true" /> {label}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight">{children}</div>
    </>
  );
  return href ? (
    <Link
      href={href}
      className="rounded-xl border border-border bg-surface p-4 shadow-xs transition-colors hover:border-foreground/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </Link>
  ) : (
    <div className="rounded-xl border border-border bg-surface p-4 shadow-xs">{body}</div>
  );
}

export function WorkspaceOverview() {
  const ws = useCurrentWorkspace();
  const base = `/w/${ws.slug}`;
  const canInvite = can(ws, 'MANAGE_INVITATIONS');
  const canAudit = can(ws, 'VIEW_AUDIT_LOG');
  const [inviteOpen, setInviteOpen] = useState(false);
  const pending = useInvitations(ws.id, 'PENDING', canInvite);
  const activity = useAudit(ws.id, {}, 8, canAudit);
  const members = useMembers(ws.id, { query: '', role: '', sort: 'JOINED' }, 6);

  const pendingCount = pending.data?.pages[0]?.items.length ?? 0;
  const pendingMore = !!pending.data?.pages[0]?.nextCursor;

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <WorkspaceAvatar
          name={ws.name}
          avatarUrl={ws.avatarUrl}
          iconEmoji={ws.iconEmoji}
          iconColor={ws.iconColor}
          size="lg"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-2xl font-semibold tracking-tight">{ws.name}</h1>
            <Badge tone={ws.role === 'OWNER' ? 'primary' : 'neutral'}>{ROLE_LABEL[ws.role]}</Badge>
          </div>
          <p
            className={cn(
              'mt-1 max-w-2xl text-sm',
              ws.description ? 'text-muted-foreground' : 'italic text-muted-foreground/70',
            )}
          >
            {ws.description ?? 'No description yet.'}
          </p>
        </div>
        {canInvite && (
          <ServerButton onClick={() => setInviteOpen(true)} className="shrink-0">
            <UserPlus aria-hidden="true" /> Invite people
          </ServerButton>
        )}
      </div>

      <div
        className={cn('grid grid-cols-2 gap-3', canInvite ? 'lg:grid-cols-4' : 'lg:grid-cols-3')}
      >
        <Stat icon={Users} label="Members" href={`${base}/members`}>
          {ws.memberCount}
        </Stat>
        {canInvite && (
          <Stat icon={Mail} label="Pending invitations" href={`${base}/invitations`}>
            {pending.isPending ? (
              <Skeleton className="h-8 w-10" />
            ) : pending.isError ? (
              <span className="text-sm font-normal text-muted-foreground">Unavailable</span>
            ) : (
              `${pendingCount}${pendingMore ? '+' : ''}`
            )}
          </Stat>
        )}
        <Stat icon={Shield} label="Your role">
          <span className="text-lg">{ROLE_LABEL[ws.role]}</span>
          <p className="mt-0.5 text-xs font-normal text-muted-foreground">
            {ROLE_DESCRIPTION[ws.role]}
          </p>
        </Stat>
        <Stat icon={CalendarDays} label="Created">
          <span className="text-lg">{formatDate(ws.createdAt)}</span>
          <p className="mt-0.5 truncate text-xs font-normal text-muted-foreground">
            Owner: {ws.owner.fullName}
          </p>
        </Stat>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        {canAudit ? (
          <Card className="p-5">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Recent activity</h2>
              <Link
                href={`${base}/activity`}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                View all <ArrowRight className="size-3" aria-hidden="true" />
              </Link>
            </div>
            {activity.isPending ? (
              <div className="space-y-3 py-2" role="status" aria-label="Loading activity">
                {Array.from({ length: 5 }, (_, i) => (
                  <div key={i} className="flex items-center gap-3">
                    <Skeleton className="size-6 rounded-full" />
                    <Skeleton className="h-4 flex-1" />
                  </div>
                ))}
              </div>
            ) : activity.isError ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {workspaceErrorMessage(activity.error)}{' '}
                <button
                  type="button"
                  className="font-medium text-primary hover:underline"
                  onClick={() => activity.refetch()}
                >
                  Retry
                </button>
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {activity.data.pages[0]?.items.map((e) => (
                  <ActivityLine key={e.id} e={e} />
                ))}
                {activity.data.pages[0]?.items.length === 0 && (
                  <li className="py-6 text-center text-sm text-muted-foreground">
                    No activity yet.
                  </li>
                )}
              </ul>
            )}
          </Card>
        ) : (
          <Card className="p-5">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Recently joined</h2>
              <Link
                href={`${base}/members`}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                All members <ArrowRight className="size-3" aria-hidden="true" />
              </Link>
            </div>
            {members.isPending ? (
              <div className="space-y-3 py-2" role="status" aria-label="Loading members">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-6" />
                ))}
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {members.data?.pages[0]?.items.map((m) => (
                  <li key={m.userId} className="flex items-center gap-3 py-2.5 text-sm">
                    <UserAvatar id={m.userId} name={m.fullName} size="sm" />
                    <span className="flex-1 truncate">{m.fullName}</span>
                    <span className="text-xs text-muted-foreground">{ROLE_LABEL[m.role]}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}

        <Card className="h-fit p-5">
          <h2 className="mb-3 text-sm font-semibold">Quick actions</h2>
          <div className="flex flex-col gap-1">
            {canInvite && (
              <QuickAction icon={UserPlus} onClick={() => setInviteOpen(true)}>
                Invite people
              </QuickAction>
            )}
            <QuickAction icon={Users} href={`${base}/members`}>
              {can(ws, 'MANAGE_MEMBERS') ? 'Manage members' : 'View members'}
            </QuickAction>
            {canAudit && (
              <QuickAction icon={History} href={`${base}/activity`}>
                Review activity
              </QuickAction>
            )}
            <QuickAction icon={Settings} href={`${base}/settings`}>
              Workspace settings
            </QuickAction>
          </div>
        </Card>
      </div>
      {canInvite && <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} />}
    </div>
  );
}

function QuickAction({
  icon: Icon,
  href,
  onClick,
  children,
}: {
  icon: typeof Users;
  href?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const cls = cn(
    buttonVariants({ variant: 'ghost', size: 'sm' }),
    'h-9 justify-start px-2.5 text-muted-foreground hover:text-foreground [&_svg]:text-muted-foreground',
  );
  return href ? (
    <Link href={href} className={cls}>
      <Icon aria-hidden="true" /> {children}
    </Link>
  ) : (
    <button type="button" onClick={onClick} className={cls}>
      <Icon aria-hidden="true" /> {children}
    </button>
  );
}
