import { api } from '../api/client';
import type {
  CreateDocumentInput,
  DocumentAccessView,
  DocumentVisibility,
  GrantableAccess,
  PrivateDocumentPage,
  TransferResult,
  DocumentDetail,
  DocumentPage,
  MoveDocumentInput,
  RecentList,
  SaveAsTemplateInput,
  TemplateList,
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

  // ---- templates and copies (M8)
  /** Built-in templates and the workspace templates you can read. */
  templates: (ws: string) =>
    api<TemplateList>(`/api/v1/workspaces/${encodeURIComponent(ws)}/templates`),
  /** A new workspace template with a copy of the page (the page is unchanged). */
  saveAsTemplate: (ws: string, id: string, body: SaveAsTemplateInput) =>
    api<DocumentDetail>(`${doc(ws, id)}/save-as-template`, { body }),

  // ---- sharing (M3)
  /** Visibility, owner and your access; `grants` only if you may share. */
  access: (ws: string, id: string) => api<DocumentAccessView>(`${doc(ws, id)}/access`),
  grant: (ws: string, id: string, userId: string, access: GrantableAccess) =>
    api<DocumentAccessView>(`${doc(ws, id)}/access/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: { access },
    }),
  revoke: (ws: string, id: string, userId: string) =>
    api<DocumentAccessView>(`${doc(ws, id)}/access/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    }),
  setVisibility: (ws: string, id: string, visibility: DocumentVisibility, version: number) =>
    api<DocumentAccessView>(`${doc(ws, id)}/visibility`, {
      method: 'PATCH',
      body: { visibility, version },
    }),
  transferOwner: (
    ws: string,
    id: string,
    body: { newOwnerId: string; version: number; previousOwnerAccess?: GrantableAccess },
  ) => api<TransferResult>(`${doc(ws, id)}/transfer-owner`, { body }),
  /** Workspace OWNER/ADMIN only: private pages' metadata, never content. */
  privateDocuments: (
    ws: string,
    f: { formerMembersOnly?: boolean; cursor?: string; limit?: number } = {},
  ) =>
    api<PrivateDocumentPage>(
      `${docs(ws)}/private${qs({ formerMembersOnly: f.formerMembersOnly ? 'true' : undefined, cursor: f.cursor, limit: f.limit })}`,
    ),
};
