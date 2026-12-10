import { api } from '../api/client';
import type {
  CreateDocumentInput,
  DocumentDetail,
  DocumentPage,
  MoveDocumentInput,
  RecentList,
  TrashPage,
  UpdateDocumentInput,
} from '../api/types';

/** Thin, typed wrappers over the document endpoints (docs/API_DOCUMENTATION.md, "Documents"). */

const docs = (ws: string) => `/api/v1/workspaces/${encodeURIComponent(ws)}/documents`;
const doc = (ws: string, id: string) => `${docs(ws)}/${encodeURIComponent(id)}`;

function qs(params: Record<string, string | number | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const documentApi = {
  /** Child pages you can see, in order; top-level pages without a parent. */
  children: (ws: string, f: { parentId?: string | null; cursor?: string; limit?: number } = {}) =>
    api<DocumentPage>(
      `${docs(ws)}${qs({ parentId: f.parentId, cursor: f.cursor, limit: f.limit })}`,
    ),
  get: (ws: string, id: string) => api<DocumentDetail>(doc(ws, id)),
  /** `body.id` should always be set (see newDocumentId): a retry then returns the same page. */
  create: (ws: string, body: CreateDocumentInput) => api<DocumentDetail>(docs(ws), { body }),
  update: (ws: string, id: string, body: UpdateDocumentInput) =>
    api<DocumentDetail>(doc(ws, id), { method: 'PATCH', body }),
  move: (ws: string, id: string, body: MoveDocumentInput) =>
    api<DocumentDetail>(`${doc(ws, id)}/move`, { body }),
  trash: (ws: string, id: string) => api<void>(`${doc(ws, id)}/trash`, { method: 'POST' }),
  restore: (ws: string, id: string) => api<void>(`${doc(ws, id)}/restore`, { method: 'POST' }),
  purge: (ws: string, id: string) => api<void>(doc(ws, id), { method: 'DELETE' }),
  trashList: (ws: string, f: { cursor?: string; limit?: number } = {}) =>
    api<TrashPage>(`${docs(ws)}/trash${qs({ cursor: f.cursor, limit: f.limit })}`),
  recent: (ws: string) => api<RecentList>(`${docs(ws)}/recent`),
  recordVisit: (ws: string, id: string) => api<void>(`${doc(ws, id)}/visits`, { method: 'POST' }),
};
