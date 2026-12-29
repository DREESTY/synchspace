'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  LogOut,
  MoreHorizontal,
  Search,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { PageHeader } from '@/components/ui/page-header';
import { Select } from '@/components/ui/select';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Alert } from '@/components/ui/alert';
import { ServerButton, ServerMenuItem } from '@/components/ui/server-action';
import type { InvitableRole, Member, Role, WorkspaceList } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { useDebounced } from '@/lib/use-debounced';
import { memberApi, type MemberSort } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, useMembers } from '@/lib/workspaces/hooks';
import {
  assignableRoles,
  can,
  canManageMember,
  formatDate,
  ROLE_DESCRIPTION,
  ROLE_LABEL,
  ROLE_ORDER,
} from '@/lib/workspaces/model';
import { UserAvatar } from './avatars';
import { InviteDialog } from './invite-dialog';
import { useCurrentWorkspace } from './workspace-gate';

const ROLE_TONE: Record<Role, 'primary' | 'success' | 'neutral'> = {
  OWNER: 'primary',
  ADMIN: 'success',
  EDITOR: 'neutral',
  VIEWER: 'neutral',
};

export function RoleBadge({ role }: { role: Role }) {
  return <Badge tone={ROLE_TONE[role]}>{ROLE_LABEL[role]}</Badge>;
}

/** Leave flow, shared by the members page and the settings danger zone. */
export function useLeaveWorkspace() {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  return useMutation({
    mutationFn: () => memberApi.leave(ws.id),
    onSuccess: () => {
      toast({ title: `You left ${ws.name}` });
      qc.removeQueries({ queryKey: keys.workspace(ws.slug) });
      // Drop it from the cached list before going home: /app reopens the last-used workspace
      // from that list, and would otherwise send the user straight back into this one.
      qc.setQueryData<WorkspaceList>(keys.workspaceList('ACTIVE'), (old) => {
        if (!old) return old;
        const { lastWorkspaceId, ...rest } = old;
        const items = old.items.filter((w) => w.id !== ws.id);
        return lastWorkspaceId && lastWorkspaceId !== ws.id
          ? { ...rest, items, lastWorkspaceId }
          : { ...rest, items };
      });
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      router.replace('/app');
    },
  });
}

export function LeaveDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const ws = useCurrentWorkspace();
  const leave = useLeaveWorkspace();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => {
        if (!o) leave.reset();
        onOpenChange(o);
      }}
      title={`Leave ${ws.name}?`}
      description="You'll lose access right away. To come back, someone will need to invite you again."
      confirmLabel="Leave workspace"
      busy={leave.isPending}
      error={leave.error ? workspaceErrorMessage(leave.error) : null}
      onConfirm={() => leave.mutate()}
    />
  );
}

export function MembersPage() {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  const [sort, setSort] = useState<MemberSort>('NAME');
  const q = useDebounced(query);
  const list = useMembers(ws.id, { query: q, role, sort });
  const [inviteOpen, setInviteOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  // Ids, not objects: the dialog always reads the latest row (fresh version after a refetch).
  const [roleTargetId, setRoleTargetId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.members(ws.id) });
    void qc.invalidateQueries({ queryKey: keys.workspace(ws.slug) });
    void qc.invalidateQueries({ queryKey: keys.audit(ws.id) });
  };

  const remove = useMutation({
    mutationFn: (m: Member) => memberApi.remove(ws.id, m.userId),
    onSuccess: (_, m) => {
      toast({ title: `${m.fullName} was removed` });
      setRemoveTarget(null);
      refresh();
    },
    onError: (err) => {
      if (isCode(err, 'MEMBER_NOT_FOUND')) refresh();
    },
  });

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const roleTarget = items.find((m) => m.userId === roleTargetId) ?? null;
  const counts = list.data?.pages[0]?.roleCounts;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : ws.memberCount;
  const canManage = can(ws, 'MANAGE_MEMBERS');
  const showEmail = items.some((m) => m.email !== undefined);
  const filtered = q.trim() !== '' || role !== '';

  return (
    <div>
      <PageHeader
        title="Members"
        description={`${total} ${total === 1 ? 'person has' : 'people have'} access to ${ws.name}.`}
        actions={
          <>
            {ws.role !== 'OWNER' && (
              <ServerButton variant="secondary" onClick={() => setLeaveOpen(true)}>
                <LogOut aria-hidden="true" /> Leave
              </ServerButton>
            )}
            {can(ws, 'MANAGE_INVITATIONS') && (
              <ServerButton onClick={() => setInviteOpen(true)}>
                <UserPlus aria-hidden="true" /> Invite
              </ServerButton>
            )}
          </>
        }
      />

      <div className="mb-4 flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              canManage ? 'Search by name, username or email' : 'Search by name or username'
            }
            aria-label="Search members"
            className="pl-9"
            maxLength={100}
          />
        </div>
        <Select
          value={role}
          onChange={(e) => setRole(e.target.value as Role | '')}
          aria-label="Filter by role"
          className="sm:w-44"
        >
          <option value="">All roles{counts ? ` (${total})` : ''}</option>
          {ROLE_ORDER.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
              {counts ? ` (${counts[r] ?? 0})` : ''}
            </option>
          ))}
        </Select>
        <Select
          value={sort}
          onChange={(e) => setSort(e.target.value as MemberSort)}
          aria-label="Sort members"
          className="sm:w-40"
        >
          <option value="NAME">Sort by name</option>
          <option value="JOINED">Newest first</option>
          <option value="ROLE">Sort by role</option>
        </Select>
      </div>

      {list.isPending ? (
        <LoadingRegion label="Loading members">
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            {Array.from({ length: 5 }, (_, i) => (
              <div
                key={i}
                className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-0"
              >
                <Skeleton className="size-8 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <Skeleton className="h-5 w-16 rounded-full" />
              </div>
            ))}
          </div>
        </LoadingRegion>
      ) : list.isError && items.length === 0 ? (
        <Alert tone="error" title="We couldn't load members">
          <p>{workspaceErrorMessage(list.error)}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => list.refetch()}>
            Try again
          </Button>
        </Alert>
      ) : items.length === 0 ? (
        <EmptyState icon={Users} title={filtered ? 'No matching members' : 'No members'}>
          {filtered ? 'Try a different search or role.' : null}
        </EmptyState>
      ) : (
        <div
          className={cn(
            'overflow-hidden rounded-xl border border-border bg-surface shadow-xs transition-opacity',
            list.isFetching && !list.isFetchingNextPage && 'opacity-70',
          )}
        >
          <table className="w-full text-sm">
            <caption className="sr-only">Workspace members</caption>
            <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Member
                </th>
                {showEmail && (
                  <th scope="col" className="hidden px-4 py-2.5 font-medium md:table-cell">
                    Email
                  </th>
                )}
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Role
                </th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">
                  Joined
                </th>
                <th scope="col" className="w-12 px-2 py-2.5">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.map((m) => {
                const manageable = canManage && canManageMember(ws.role, m);
                return (
                  <tr key={m.userId} className="transition-colors hover:bg-muted/30">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <UserAvatar id={m.userId} name={m.fullName} />
                        <div className="min-w-0">
                          <p className="truncate font-medium">
                            {m.fullName}
                            {m.you && (
                              <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                                (you)
                              </span>
                            )}
                          </p>
                          {m.username && (
                            <p className="truncate text-xs text-muted-foreground">@{m.username}</p>
                          )}
                        </div>
                      </div>
                    </td>
                    {showEmail && (
                      <td className="hidden max-w-56 truncate px-4 py-3 text-muted-foreground md:table-cell">
                        {m.email}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <RoleBadge role={m.role} />
                    </td>
                    <td className="hidden whitespace-nowrap px-4 py-3 text-muted-foreground sm:table-cell">
                      <time dateTime={m.joinedAt}>{formatDate(m.joinedAt)}</time>
                    </td>
                    <td className="px-2 py-3 text-right">
                      {manageable ? (
                        <Menu>
                          <MenuTrigger
                            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
                            aria-label={`Actions for ${m.fullName}`}
                          >
                            <MoreHorizontal className="size-4" aria-hidden="true" />
                          </MenuTrigger>
                          <MenuContent>
                            <ServerMenuItem
                              icon={<ShieldCheck />}
                              onSelect={() => setRoleTargetId(m.userId)}
                            >
                              Change role
                            </ServerMenuItem>
                            <MenuSeparator />
                            <ServerMenuItem
                              tone="danger"
                              icon={<UserMinus />}
                              onSelect={() => setRemoveTarget(m)}
                            >
                              Remove from workspace
                            </ServerMenuItem>
                          </MenuContent>
                        </Menu>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {list.hasNextPage && (
            <div className="border-t border-border p-2 text-center">
              <Button
                variant="ghost"
                size="sm"
                loading={list.isFetchingNextPage}
                onClick={() => list.fetchNextPage()}
              >
                Load more
              </Button>
            </div>
          )}
        </div>
      )}

      {can(ws, 'MANAGE_INVITATIONS') && (
        <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} />
      )}
      <LeaveDialog open={leaveOpen} onOpenChange={setLeaveOpen} />
      <ChangeRoleDialog
        member={roleTargetId ? roleTarget : null}
        open={roleTargetId !== null}
        onClose={() => setRoleTargetId(null)}
        onChanged={refresh}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(o) => {
          if (!o) {
            setRemoveTarget(null);
            remove.reset();
          }
        }}
        title={`Remove ${removeTarget?.fullName ?? 'member'}?`}
        description="They lose access immediately and are notified by email. You can invite them again later."
        confirmLabel="Remove member"
        busy={remove.isPending}
        error={remove.error ? workspaceErrorMessage(remove.error) : null}
        onConfirm={() => removeTarget && remove.mutate(removeTarget)}
      />
    </div>
  );
}

function ChangeRoleDialog({
  member,
  open,
  onClose,
  onChanged,
}: {
  member: Member | null;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const ws = useCurrentWorkspace();
  const { toast } = useToast();
  const options = assignableRoles(ws.role);
  const [role, setRole] = useState<InvitableRole | ''>('');
  const current = member?.role;
  const selected: InvitableRole | '' = role || (current && current !== 'OWNER' ? current : '');
  const change = useMutation({
    mutationFn: ({ m, r }: { m: Member; r: InvitableRole }) =>
      memberApi.changeRole(ws.id, m.userId, r, m.version),
    onSuccess: (updated) => {
      toast({
        title: 'Role updated',
        description: `${updated.fullName} is now ${ROLE_LABEL[updated.role].toLowerCase()}.`,
      });
      setRole('');
      onClose();
      onChanged();
    },
    onError: (err) => {
      // Stale version or the member is gone: reload so the next attempt uses fresh data.
      if (isCode(err, 'VERSION_CONFLICT', 'MEMBER_NOT_FOUND')) onChanged();
    },
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          setRole('');
          change.reset();
          onClose();
        }
      }}
      tone="primary"
      title={`Change ${member?.fullName ?? 'member'}'s role`}
      description="The change takes effect on their next request, and they're notified by email."
      confirmLabel="Save role"
      busy={change.isPending}
      confirmDisabled={!selected || selected === current}
      error={change.error ? workspaceErrorMessage(change.error) : null}
      onConfirm={() => member && selected && change.mutate({ m: member, r: selected })}
    >
      <fieldset className="space-y-2">
        <legend className="sr-only">Role</legend>
        {options.map((r) => (
          <label
            key={r}
            className={cn(
              'flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors',
              selected === r ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
            )}
          >
            <input
              type="radio"
              name="role"
              value={r}
              checked={selected === r}
              onChange={() => setRole(r)}
              className="mt-0.5 accent-[var(--primary)]"
              disabled={change.isPending}
            />
            <span>
              <span className="block text-sm font-medium">
                {ROLE_LABEL[r]}
                {current === r && (
                  <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                    (current)
                  </span>
                )}
              </span>
              <span className="block text-xs text-muted-foreground">{ROLE_DESCRIPTION[r]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {ws.role === 'ADMIN' && (
        <p className="text-xs text-muted-foreground">Only the owner can make someone an admin.</p>
      )}
    </ConfirmDialog>
  );
}
