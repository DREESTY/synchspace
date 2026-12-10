import { api } from '../api/client';
import type {
  AcceptedInvitation,
  AuditPage,
  AvatarUpload,
  CreateWorkspaceInput,
  InvitableRole,
  Invitation,
  InvitationPage,
  InvitationPreview,
  InvitationStatus,
  Member,
  MemberPage,
  MyInvitation,
  Role,
  UpdateWorkspaceInput,
  WorkspaceDetail,
  WorkspaceList,
  WorkspaceStatus,
} from '../api/types';

/** Thin, typed wrappers over the workspace endpoints (docs/API_DOCUMENTATION.md). */

const ws = (id: string) => `/api/v1/workspaces/${encodeURIComponent(id)}`;

function qs(
  params: Record<string, string | number | readonly string[] | undefined | null>,
): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => p.append(k, x));
    else p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const workspaceApi = {
  list: (status: WorkspaceStatus = 'ACTIVE') =>
    api<WorkspaceList>(`/api/v1/workspaces${qs({ status })}`),
  resolve: (slug: string) => api<WorkspaceDetail>(`/api/v1/workspaces/resolve${qs({ slug })}`),
  get: (id: string) => api<WorkspaceDetail>(ws(id)),
  create: (body: CreateWorkspaceInput) => api<WorkspaceDetail>('/api/v1/workspaces', { body }),
  update: (id: string, body: UpdateWorkspaceInput) =>
    api<WorkspaceDetail>(ws(id), { method: 'PATCH', body }),
  remove: (id: string, body: { password: string; confirmName: string }) =>
    api<void>(ws(id), { method: 'DELETE', body }),
  restore: (id: string) => api<WorkspaceDetail>(`${ws(id)}/restore`, { method: 'POST' }),
  switchTo: (id: string) => api<void>(`${ws(id)}/switch`, { method: 'POST' }),
  startAvatarUpload: (id: string, body: { contentType: string; size: number }) =>
    api<AvatarUpload>(`${ws(id)}/avatar/uploads`, { body }),
  confirmAvatarUpload: (id: string, uploadId: string) =>
    api<WorkspaceDetail>(`${ws(id)}/avatar/uploads/${encodeURIComponent(uploadId)}/confirm`, {
      method: 'POST',
    }),
  removeAvatar: (id: string) => api<void>(`${ws(id)}/avatar`, { method: 'DELETE' }),
};

export type MemberSort = 'NAME' | 'JOINED' | 'ROLE';

export const memberApi = {
  list: (
    id: string,
    f: { query?: string; role?: Role | ''; sort?: MemberSort; cursor?: string; limit?: number },
  ) =>
    api<MemberPage>(
      `${ws(id)}/members${qs({ query: f.query?.trim(), role: f.role, sort: f.sort, cursor: f.cursor, limit: f.limit })}`,
    ),
  changeRole: (id: string, userId: string, role: InvitableRole, version: number) =>
    api<Member>(`${ws(id)}/members/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: { role, version },
    }),
  remove: (id: string, userId: string) =>
    api<void>(`${ws(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  leave: (id: string) => api<void>(`${ws(id)}/leave`, { method: 'POST' }),
  transferOwnership: (
    id: string,
    body: { newOwnerId: string; password: string; version: number },
  ) => api<WorkspaceDetail>(`${ws(id)}/transfer-ownership`, { body }),
};

export const invitationApi = {
  list: (id: string, f: { status?: InvitationStatus | ''; cursor?: string; limit?: number }) =>
    api<InvitationPage>(`${ws(id)}/invitations${qs(f)}`),
  create: (id: string, body: { email: string; role?: InvitableRole }) =>
    api<Invitation>(`${ws(id)}/invitations`, { body }),
  resend: (id: string, invitationId: string) =>
    api<Invitation>(`${ws(id)}/invitations/${encodeURIComponent(invitationId)}/resend`, {
      method: 'POST',
    }),
  revoke: (id: string, invitationId: string) =>
    api<void>(`${ws(id)}/invitations/${encodeURIComponent(invitationId)}`, { method: 'DELETE' }),
  /** Public: no session needed. */
  preview: (token: string) =>
    api<InvitationPreview>('/api/v1/invitations/preview', { body: { token }, auth: false }),
  accept: (token: string) =>
    api<AcceptedInvitation>('/api/v1/invitations/accept', { body: { token } }),
  reject: (token: string) => api<void>('/api/v1/invitations/reject', { body: { token } }),
  mine: () => api<{ items: MyInvitation[] }>('/api/v1/me/invitations'),
  acceptMine: (invitationId: string) =>
    api<AcceptedInvitation>(`/api/v1/me/invitations/${encodeURIComponent(invitationId)}/accept`, {
      method: 'POST',
    }),
  rejectMine: (invitationId: string) =>
    api<void>(`/api/v1/me/invitations/${encodeURIComponent(invitationId)}/reject`, {
      method: 'POST',
    }),
};

export interface AuditFilters {
  actorId?: string;
  actions?: string[];
  category?: string;
  targetType?: string;
  from?: string;
  to?: string;
  order?: 'DESC' | 'ASC';
}

export const auditApi = {
  list: (id: string, f: AuditFilters & { cursor?: string; limit?: number }) =>
    api<AuditPage>(
      `${ws(id)}/audit-events${qs({
        actorId: f.actorId,
        action: f.actions,
        category: f.category,
        targetType: f.targetType,
        from: f.from,
        to: f.to,
        order: f.order,
        cursor: f.cursor,
        limit: f.limit,
      })}`,
    ),
};

/**
 * Uploads to the presigned URL with progress (fetch has no upload progress). The URL points at
 * object storage directly; the signed Content-Type/Length headers must be sent as given.
 */
export function putWithProgress(
  upload: AvatarUpload,
  file: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method || 'PUT', upload.url);
    for (const [k, v] of Object.entries(upload.headers ?? {})) {
      // Browsers set Content-Length themselves and refuse to let scripts set it.
      if (k.toLowerCase() !== 'content-length') xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed (${xhr.status})`));
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}
