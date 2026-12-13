import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AttachmentList, AttachmentView } from '../api/types';
import { ApiError } from '../api/errors';
import { attachmentApi } from './api';

export const attKeys = {
  all: (ws: string, doc: string) => ['attachments', ws, doc] as const,
  list: (ws: string, doc: string) => ['attachments', ws, doc, 'list'] as const,
  one: (ws: string, doc: string, id: string) => ['attachments', ws, doc, 'one', id] as const,
  link: (ws: string, doc: string, id: string) => ['attachments', ws, doc, 'link', id] as const,
  usage: (ws: string) => ['attachments', ws, 'usage'] as const,
};

/** Links last about a minute: reuse one for 40 s, then fetch a fresh one when needed again. */
export const LINK_STALE_MS = 40_000;

const noRetryOn404 = (count: number, e: unknown) =>
  !(e instanceof ApiError && [403, 404].includes(e.status)) && count < 2;

export function useAttachments(ws: string, doc: string, enabled = true) {
  return useQuery({
    queryKey: attKeys.list(ws, doc),
    queryFn: () => attachmentApi.list(ws, doc),
    enabled,
    retry: noRetryOn404,
  });
}

/** One attachment's details (from the page's list when it's loaded). */
export function useAttachment(ws: string, doc: string, id: string | null) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: attKeys.one(ws, doc, id ?? ''),
    queryFn: () => attachmentApi.get(ws, doc, id!),
    enabled: !!id,
    retry: noRetryOn404,
    initialData: () =>
      qc.getQueryData<AttachmentList>(attKeys.list(ws, doc))?.items.find((a) => a.id === id),
  });
}

/** A short-lived link to show an image inline. */
export function useAttachmentLink(ws: string, doc: string, id: string | null) {
  return useQuery({
    queryKey: attKeys.link(ws, doc, id ?? ''),
    queryFn: () => attachmentApi.link(ws, doc, id!),
    enabled: !!id,
    staleTime: LINK_STALE_MS,
    gcTime: LINK_STALE_MS,
    retry: noRetryOn404,
  });
}

export function useStorageUsage(ws: string) {
  return useQuery({ queryKey: attKeys.usage(ws), queryFn: () => attachmentApi.usage(ws) });
}

export function useDeleteAttachment(ws: string, doc: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => attachmentApi.remove(ws, doc, id),
    onSuccess: (_v, id) => {
      qc.setQueryData<AttachmentList>(attKeys.list(ws, doc), (old) =>
        old ? { items: old.items.filter((a) => a.id !== id) } : old,
      );
      qc.removeQueries({ queryKey: attKeys.link(ws, doc, id) });
      void qc.invalidateQueries({ queryKey: attKeys.all(ws, doc) });
      void qc.invalidateQueries({ queryKey: attKeys.usage(ws) });
    },
  });
}

/** After an upload: show it in the list at once. */
export function addToList(
  qc: ReturnType<typeof useQueryClient>,
  ws: string,
  doc: string,
  att: AttachmentView,
) {
  qc.setQueryData<AttachmentList>(attKeys.list(ws, doc), (old) =>
    old && !old.items.some((a) => a.id === att.id) ? { items: [...old.items, att] } : old,
  );
  qc.setQueryData(attKeys.one(ws, doc, att.id), att);
  void qc.invalidateQueries({ queryKey: attKeys.list(ws, doc) });
  void qc.invalidateQueries({ queryKey: attKeys.usage(ws) });
}

/**
 * Opens a file in a new tab (on the storage origin, never inside this app) or downloads it, with a
 * link fetched just now. The tab is opened synchronously so pop-up blockers allow it.
 */
export async function openAttachment(
  ws: string,
  doc: string,
  id: string,
  mode: 'open' | 'download',
): Promise<void> {
  if (mode === 'open') {
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      const { url } = await attachmentApi.link(ws, doc, id, false);
      if (tab) tab.location.href = url;
      else window.location.assign(url);
    } catch (e) {
      tab?.close();
      throw e;
    }
    return;
  }
  const { url } = await attachmentApi.link(ws, doc, id, true);
  // Content-Disposition: attachment, so navigating to it downloads without leaving the page.
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener noreferrer';
  document.body.append(a);
  a.click();
  a.remove();
}
