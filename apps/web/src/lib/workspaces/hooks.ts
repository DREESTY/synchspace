'use client';

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type { InvitationStatus, Role, WorkspaceDetail } from '../api/types';
import {
  auditApi,
  invitationApi,
  memberApi,
  workspaceApi,
  type AuditFilters,
  type MemberSort,
} from './api';

export const keys = {
  workspaces: ['workspaces'] as const,
  workspaceList: (status: string) => ['workspaces', 'list', status] as const,
  workspace: (slug: string) => ['workspace', slug] as const,
  members: (id: string) => ['members', id] as const,
  invitations: (id: string) => ['invitations', id] as const,
  audit: (id: string) => ['audit', id] as const,
  myInvitations: ['my-invitations'] as const,
};

export function useWorkspaces() {
  return useQuery({ queryKey: keys.workspaceList('ACTIVE'), queryFn: () => workspaceApi.list() });
}

export function useDeletedWorkspaces(enabled = true) {
  return useQuery({
    queryKey: keys.workspaceList('DELETED'),
    queryFn: () => workspaceApi.list('DELETED'),
    enabled,
  });
}

/** The workspace in the URL. A 404 means "not a member or gone": the same answer either way. */
export function useWorkspace(slug: string) {
  return useQuery({
    queryKey: keys.workspace(slug),
    queryFn: () => workspaceApi.resolve(slug),
    enabled: slug !== '',
  });
}

/** Stores a fresh detail (from a mutation response) and refreshes the switcher list. */
export function putWorkspace(qc: QueryClient, ws: WorkspaceDetail, previousSlug?: string) {
  if (previousSlug && previousSlug !== ws.slug)
    qc.removeQueries({ queryKey: keys.workspace(previousSlug) });
  qc.setQueryData(keys.workspace(ws.slug), ws);
  void qc.invalidateQueries({ queryKey: keys.workspaces });
}

export function useMembers(
  id: string | undefined,
  f: { query: string; role: Role | ''; sort: MemberSort },
  limit = 25,
) {
  return useInfiniteQuery({
    queryKey: [...keys.members(id ?? ''), f, limit],
    queryFn: ({ pageParam }) =>
      memberApi.list(id!, { ...f, ...(pageParam ? { cursor: pageParam } : {}), limit }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!id,
    placeholderData: (prev) => prev,
  });
}

export function useInvitations(
  id: string | undefined,
  status: InvitationStatus | '',
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: [...keys.invitations(id ?? ''), status],
    queryFn: ({ pageParam }) =>
      invitationApi.list(id!, { status, ...(pageParam ? { cursor: pageParam } : {}), limit: 25 }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!id && enabled,
  });
}

export function useAudit(id: string | undefined, f: AuditFilters, limit = 25, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...keys.audit(id ?? ''), f, limit],
    queryFn: ({ pageParam }) =>
      auditApi.list(id!, { ...f, ...(pageParam ? { cursor: pageParam } : {}), limit }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!id && enabled,
    placeholderData: (prev) => prev,
  });
}

export function useMyInvitations() {
  return useQuery({ queryKey: keys.myInvitations, queryFn: () => invitationApi.mine() });
}

/** Records the last-used workspace server-side (best effort) so /app reopens it. */
export function useSwitchWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => workspaceApi.switchTo(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.workspaceList('ACTIVE') }),
  });
}
