import { api } from '../api/client';
import type {
  AttachmentList,
  AttachmentView,
  DownloadLink,
  StorageUsage,
  UploadTicket,
} from '../api/types';

/** Typed wrappers over the attachment endpoints (docs/API_DOCUMENTATION.md, "Attachments"). */

const base = (ws: string, doc: string) =>
  `/api/v1/workspaces/${encodeURIComponent(ws)}/documents/${encodeURIComponent(doc)}/attachments`;

export const attachmentApi = {
  list: (ws: string, doc: string) => api<AttachmentList>(base(ws, doc)),
  get: (ws: string, doc: string, id: string) =>
    api<AttachmentView>(`${base(ws, doc)}/${encodeURIComponent(id)}`),
  start: (
    ws: string,
    doc: string,
    body: { filename: string; contentType: string; size: number },
    signal?: AbortSignal,
  ) => api<UploadTicket>(`${base(ws, doc)}/uploads`, { body, ...(signal ? { signal } : {}) }),
  confirm: (ws: string, doc: string, uploadId: string, signal?: AbortSignal) =>
    api<AttachmentView>(`${base(ws, doc)}/uploads/${encodeURIComponent(uploadId)}/confirm`, {
      method: 'POST',
      ...(signal ? { signal } : {}),
    }),
  /** A link that works for about a minute: request a new one each time it's needed. */
  link: (ws: string, doc: string, id: string, download?: boolean) =>
    api<DownloadLink>(
      `${base(ws, doc)}/${encodeURIComponent(id)}/url${download === undefined ? '' : `?download=${download}`}`,
    ),
  remove: (ws: string, doc: string, id: string) =>
    api<void>(`${base(ws, doc)}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  usage: (ws: string) => api<StorageUsage>(`/api/v1/workspaces/${encodeURIComponent(ws)}/storage`),
};
