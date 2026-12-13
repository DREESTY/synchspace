'use client';

import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type { DocumentAccess, DocumentPage, DocumentSummary, Role } from '../api/types';
import { documentApi } from './api';
import { docKeys } from './hooks';

/**
 * What the UI offers, mirroring the backend's rules (DocumentAccessPolicy) so actions are hidden or
 * disabled exactly when the API would refuse them. The server still decides every request; these
 * only avoid offering what would fail.
 */
export const canEdit = (access: DocumentAccess | undefined) =>
  access === 'EDIT' || access === 'MANAGE';

export const canManage = (access: DocumentAccess | undefined) => access === 'MANAGE';

/** Top-level pages: OWNER, ADMIN and EDITOR (VIEWER never). */
export const canCreateTopLevel = (role: Role | undefined) =>
  role === 'OWNER' || role === 'ADMIN' || role === 'EDITOR';

/** The delete right (trash, restore, delete for good): OWNER/ADMIN on any page, EDITOR on their own. */
export function canDelete(role: Role | undefined, ownerId: string, meId: string | undefined) {
  if (role === 'OWNER' || role === 'ADMIN') return true;
  return role === 'EDITOR' && !!meId && ownerId === meId;
}

type Children = InfiniteData<DocumentPage, string>;

function items(data: Children | undefined): DocumentSummary[] {
  return data?.pages.flatMap((p) => p.items) ?? [];
}

function withItems(data: Children | undefined, list: DocumentSummary[]): Children {
  if (!data) return { pages: [{ items: list }], pageParams: [''] };
  // Everything in the first page; the next cursor (if any) still points past the old last item.
  const last = data.pages[data.pages.length - 1];
  return {
    pages: [{ items: list, ...(last?.nextCursor ? { nextCursor: last.nextCursor } : {}) }],
    pageParams: [data.pageParams[0] ?? ''],
  };
}

export interface MoveTarget {
  /** null: the top level. */
  parentId: string | null;
  afterId?: string;
  beforeId?: string;
}

/**
 * Applies a move to the cached child lists at once; returns how to undo it. The server's answer
 * (or its refusal) then replaces the guess: every document query is refreshed afterwards.
 */
export function applyMove(
  qc: QueryClient,
  ws: string,
  doc: DocumentSummary,
  to: MoveTarget,
): () => void {
  const fromKey = docKeys.children(ws, doc.parentId ?? null);
  const toKey = docKeys.children(ws, to.parentId);
  const before = new Map<string, Children | undefined>();
  for (const key of [fromKey, toKey])
    before.set(JSON.stringify(key), qc.getQueryData<Children>(key));

  const moved: DocumentSummary = { ...doc };
  if (to.parentId) moved.parentId = to.parentId;
  else delete moved.parentId;

  const source = items(qc.getQueryData<Children>(fromKey)).filter((d) => d.id !== doc.id);
  qc.setQueryData<Children>(fromKey, (old) => withItems(old, source));

  const target = items(qc.getQueryData<Children>(toKey)).filter((d) => d.id !== doc.id);
  let at = target.length;
  if (to.afterId) {
    const i = target.findIndex((d) => d.id === to.afterId);
    if (i >= 0) at = i + 1;
  } else if (to.beforeId) {
    const i = target.findIndex((d) => d.id === to.beforeId);
    if (i >= 0) at = i;
  }
  target.splice(at, 0, moved);
  qc.setQueryData<Children>(toKey, (old) => withItems(old, target));

  // The new parent now has children (shown expandable at once).
  if (to.parentId) {
    for (const [key, data] of qc.getQueriesData<Children>({ queryKey: docKeys.all(ws) })) {
      if (!data?.pages || key[2] !== 'children') continue;
      if (!items(data).some((d) => d.id === to.parentId && !d.hasChildren)) continue;
      // Keep the first snapshot: this list may already hold the move itself.
      if (!before.has(JSON.stringify(key))) before.set(JSON.stringify(key), data);
      qc.setQueryData<Children>(key, {
        ...data,
        pages: data.pages.map((p) => ({
          ...p,
          items: p.items.map((d) => (d.id === to.parentId ? { ...d, hasChildren: true } : d)),
        })),
      });
    }
  }

  return () => {
    for (const [k, data] of before) qc.setQueryData(JSON.parse(k), data);
  };
}

export interface MoveVars extends MoveTarget {
  doc: DocumentSummary;
}

/**
 * Moves a page: shown at once (optimistic), undone if the server refuses (VERSION_CONFLICT,
 * DOCUMENT_CYCLE, depth, permission). Either way the lists are then reloaded from the server.
 */
export function useMovePage(ws: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: MoveVars) =>
      documentApi.move(ws, v.doc.id, {
        ...(v.parentId ? { parentId: v.parentId } : {}),
        ...(v.afterId ? { afterId: v.afterId } : {}),
        ...(v.beforeId ? { beforeId: v.beforeId } : {}),
        version: v.doc.version,
      }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: docKeys.all(ws) });
      return { undo: applyMove(qc, ws, v.doc, v) };
    },
    onError: (_e, _v, ctx) => ctx?.undo(),
    // The new version at once: a second move right after this one (before the refetch below
    // lands) must not be refused as a conflict with our own first move.
    onSuccess: (moved) => setCachedVersion(qc, ws, moved.id, moved.version),
    onSettled: () => void qc.invalidateQueries({ queryKey: docKeys.all(ws) }),
  });
}

function setCachedVersion(qc: QueryClient, ws: string, id: string, version: number) {
  qc.setQueriesData<InfiniteData<DocumentPage, string>>({ queryKey: docKeys.all(ws) }, (data) => {
    if (!data?.pages?.some((p) => p.items?.some((d) => d.id === id))) return data;
    return {
      ...data,
      pages: data.pages.map((p) => ({
        ...p,
        items: p.items.map((d) => (d.id === id ? { ...d, version } : d)),
      })),
    };
  });
}

/** Days until a trashed page is deleted for good (0 on the last day). */
export function daysLeft(purgeAfter: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(purgeAfter) - now) / 86_400_000));
}
