'use client';

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  DocumentAccessView,
  DocumentDetail,
  DocumentVisibility,
  GrantableAccess,
} from '../api/types';
import { documentApi } from './api';

export const docKeys = {
  /** Everything about one workspace's documents. */
  all: (ws: string) => ['documents', ws] as const,
  children: (ws: string, parentId: string | null) =>
    ['documents', ws, 'children', parentId] as const,
  detail: (ws: string, id: string) => ['documents', ws, 'detail', id] as const,
  trash: (ws: string) => ['documents', ws, 'trash'] as const,
  recent: (ws: string) => ['documents', ws, 'recent'] as const,
  access: (ws: string, id: string) => ['documents', ws, 'access', id] as const,
  privateList: (ws: string) => ['documents', ws, 'private'] as const,
  templates: (ws: string) => ['documents', ws, 'templates'] as const,
};

/**
 * Tree changes can touch any list (a move changes two parents, a trash hides a subtree), so
 * mutations refresh all of the workspace's document queries. Access stays decided by the server:
 * nothing here hides or shows a page on its own.
 */
function refresh(qc: QueryClient, ws: string, doc?: DocumentDetail) {
  if (doc) qc.setQueryData(docKeys.detail(ws, doc.id), doc);
  void qc.invalidateQueries({ queryKey: docKeys.all(ws) });
}

export function useChildren(ws: string | undefined, parentId: string | null, enabled = true) {
  return useInfiniteQuery({
    queryKey: docKeys.children(ws ?? '', parentId),
    queryFn: ({ pageParam }) =>
      documentApi.children(ws!, {
        parentId,
        ...(pageParam ? { cursor: pageParam } : {}),
        limit: 100,
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!ws && enabled,
  });
}

export function useDocument(ws: string | undefined, id: string | undefined) {
  return useQuery({
    queryKey: docKeys.detail(ws ?? '', id ?? ''),
    queryFn: () => documentApi.get(ws!, id!),
    enabled: !!ws && !!id,
  });
}

export function useRecentDocuments(ws: string | undefined) {
  return useQuery({
    queryKey: docKeys.recent(ws ?? ''),
    queryFn: () => documentApi.recent(ws!),
    enabled: !!ws,
  });
}

export function useTrash(ws: string | undefined, enabled = true) {
  return useInfiniteQuery({
    queryKey: docKeys.trash(ws ?? ''),
    queryFn: ({ pageParam }) => documentApi.trashList(ws!, pageParam ? { cursor: pageParam } : {}),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!ws && enabled,
  });
}

export interface CreateDocumentVars {
  /**
   * Chosen once, when the user acts (newDocumentId()), and part of the mutation's variables, so a
   * retry or a mutation resumed after being offline re-sends the same id and gets the same page.
   */
  id: string;
  parentId?: string | null;
  title?: string;
  visibility?: DocumentVisibility;
  /** Where the content comes from (M8): at most one. The server copies it on first open. */
  source?: PageSource;
}

export { newDocumentId } from './ids';

export function useCreateDocument(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: CreateDocumentVars) =>
      documentApi.create(ws, {
        id: v.id,
        ...(v.parentId ? { parentId: v.parentId } : {}),
        ...(v.title !== undefined ? { title: v.title } : {}),
        ...(v.visibility ? { visibility: v.visibility } : {}),
        ...(v.source ?? {}),
      }),
    onSuccess: (doc) => refresh(qc, ws, doc),
  });
}

/** A built-in template, a workspace template, or a page to copy. */
export type PageSource = { templateKey: string } | { templateId: string } | { duplicateOf: string };

export function useTemplates(ws: string | undefined, enabled = true) {
  return useQuery({
    queryKey: docKeys.templates(ws ?? ''),
    queryFn: () => documentApi.templates(ws!),
    enabled: !!ws && enabled,
  });
}

export function useSaveAsTemplate(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { pageId: string; id: string; title?: string }) =>
      documentApi.saveAsTemplate(ws, v.pageId, {
        id: v.id,
        ...(v.title ? { title: v.title } : {}),
      }),
    onSuccess: (doc) => refresh(qc, ws, doc),
  });
}

export function useUpdateDocument(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; title?: string; iconEmoji?: string; version: number }) =>
      documentApi.update(ws, v.id, {
        ...(v.title !== undefined ? { title: v.title } : {}),
        ...(v.iconEmoji !== undefined ? { iconEmoji: v.iconEmoji } : {}),
        version: v.version,
      }),
    onSuccess: (doc) => refresh(qc, ws, doc),
    onError: () => refresh(qc, ws), // e.g. VERSION_CONFLICT: load the latest
  });
}

export function useMoveDocument(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      id: string;
      parentId?: string | null;
      afterId?: string;
      beforeId?: string;
      version: number;
    }) =>
      documentApi.move(ws, v.id, {
        ...(v.parentId ? { parentId: v.parentId } : {}),
        ...(v.afterId ? { afterId: v.afterId } : {}),
        ...(v.beforeId ? { beforeId: v.beforeId } : {}),
        version: v.version,
      }),
    onSuccess: (doc) => refresh(qc, ws, doc),
    onError: () => refresh(qc, ws),
  });
}

function useTreeAction(ws: string, run: (id: string) => Promise<void>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: (_r, _e, id) => {
      qc.removeQueries({ queryKey: docKeys.detail(ws, id) });
      refresh(qc, ws);
    },
  });
}

export const useTrashDocument = (ws: string) =>
  useTreeAction(ws, (id) => documentApi.trash(ws, id));
export const useRestoreDocument = (ws: string) =>
  useTreeAction(ws, (id) => documentApi.restore(ws, id));
export const usePurgeDocument = (ws: string) =>
  useTreeAction(ws, (id) => documentApi.purge(ws, id));

/** Best effort: a failed visit record never bothers the user. */
export function useRecordVisit(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => documentApi.recordVisit(ws, id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: docKeys.recent(ws) }),
  });
}

// ---- sharing (M3) ------------------------------------------------------------------------------

export function useDocumentAccess(ws: string | undefined, id: string | undefined) {
  return useQuery({
    queryKey: docKeys.access(ws ?? '', id ?? ''),
    queryFn: () => documentApi.access(ws!, id!),
    enabled: !!ws && !!id,
  });
}

/**
 * Sharing changes can take a page away from people (or from you, e.g. an admin making a page
 * private), so every one of them refreshes all of the workspace's document queries.
 */
function useSharingAction<V>(ws: string, run: (v: V) => Promise<DocumentAccessView | unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: () => void qc.invalidateQueries({ queryKey: docKeys.all(ws) }),
  });
}

export const useGrantAccess = (ws: string) =>
  useSharingAction(ws, (v: { id: string; userId: string; access: GrantableAccess }) =>
    documentApi.grant(ws, v.id, v.userId, v.access),
  );

export const useRevokeAccess = (ws: string) =>
  useSharingAction(ws, (v: { id: string; userId: string }) =>
    documentApi.revoke(ws, v.id, v.userId),
  );

export const useSetVisibility = (ws: string) =>
  useSharingAction(ws, (v: { id: string; visibility: DocumentVisibility; version: number }) =>
    documentApi.setVisibility(ws, v.id, v.visibility, v.version),
  );

export const useTransferOwner = (ws: string) =>
  useSharingAction(
    ws,
    (v: {
      id: string;
      newOwnerId: string;
      version: number;
      previousOwnerAccess?: GrantableAccess;
    }) =>
      documentApi.transferOwner(ws, v.id, {
        newOwnerId: v.newOwnerId,
        version: v.version,
        ...(v.previousOwnerAccess ? { previousOwnerAccess: v.previousOwnerAccess } : {}),
      }),
  );

export function usePrivateDocuments(
  ws: string | undefined,
  formerMembersOnly = false,
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: [...docKeys.privateList(ws ?? ''), formerMembersOnly],
    queryFn: ({ pageParam }) =>
      documentApi.privateDocuments(ws!, {
        formerMembersOnly,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!ws && enabled,
  });
}
