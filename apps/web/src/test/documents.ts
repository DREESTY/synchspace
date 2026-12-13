import type {
  DocumentAccessView,
  DocumentDetail,
  DocumentSummary,
  TrashItem,
} from '@/lib/api/types';

/** Test data in the API's shapes (docs/API_DOCUMENTATION.md, "Documents"). */
export function summary(
  over: Partial<DocumentSummary> & Pick<DocumentSummary, 'id' | 'title'>,
): DocumentSummary {
  return {
    visibility: 'WORKSPACE',
    access: 'MANAGE',
    hasChildren: false,
    ownerId: 'user-me',
    updatedAt: '2026-12-10T10:00:00Z',
    version: 1,
    ...over,
  };
}

export function detail(
  over: Partial<DocumentDetail> & Pick<DocumentDetail, 'id' | 'title'>,
): DocumentDetail {
  return {
    workspaceId: 'ws-1',
    visibility: 'WORKSPACE',
    template: false,
    access: 'MANAGE',
    canTrash: true,
    hasChildren: false,
    path: [],
    ownerId: 'user-me',
    createdBy: 'user-me',
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
    version: 1,
    ...over,
  } as DocumentDetail;
}

export function trashItem(over: Partial<TrashItem> & Pick<TrashItem, 'id' | 'title'>): TrashItem {
  return {
    visibility: 'WORKSPACE',
    ownerId: 'user-me',
    deletedBy: 'user-me',
    deletedAt: '2026-12-10T10:00:00Z',
    purgeAfter: new Date(Date.now() + 10 * 86_400_000).toISOString(),
    ...over,
  };
}

export function accessView(over: Partial<DocumentAccessView> = {}): DocumentAccessView {
  return {
    documentId: 'd-1',
    visibility: 'WORKSPACE',
    owner: { id: 'user-me', fullName: 'Morgan Me', username: 'me' },
    ownerIsMember: true,
    yourAccess: 'MANAGE',
    canShare: true,
    canTransfer: true,
    grants: [],
    version: 3,
    ...over,
  };
}

/** A children list for GET /documents?parentId=… */
export const page = (items: DocumentSummary[]) => ({ items });
