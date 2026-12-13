import type { components } from '@syncspace/api-types';

type Schemas = components['schemas'];

/**
 * The generated OpenAPI types mark every response field optional (springdoc doesn't emit
 * `required` for Java records). `Strict` makes them required except the keys listed as optional:
 * the backend omits null fields (`default-property-inclusion: non_null`).
 */
type Strict<T, Optional extends keyof T = never> = {
  [K in Exclude<keyof T, Optional>]-?: Exclude<T[K], undefined>;
} & { [K in Optional]?: Exclude<T[K], undefined> };

export type Role = NonNullable<Schemas['MemberView']['role']>;
export type InvitableRole = Exclude<Role, 'OWNER'>;
export type Permission = NonNullable<Schemas['WorkspaceDetail']['permissions']>[number];
export type IconColor = NonNullable<Schemas['WorkspaceDetail']['iconColor']>;
export type WorkspaceStatus = NonNullable<Schemas['WorkspaceDetail']['status']>;
export type InvitationStatus = NonNullable<Schemas['InvitationView']['status']>;

export type OwnerView = Strict<Schemas['OwnerView']>;
export type Preferences = Strict<Schemas['PreferencesDto']>;
export type WorkspaceDetail = Omit<
  Strict<
    Schemas['WorkspaceDetail'],
    | 'description'
    | 'iconEmoji'
    | 'iconColor'
    | 'avatarUrl'
    | 'preferences'
    | 'archivedAt'
    | 'deletedAt'
    | 'purgeAfter'
  >,
  'owner' | 'preferences'
> & { owner: OwnerView; preferences?: Preferences };
export type WorkspaceSummary = Strict<
  Schemas['WorkspaceSummary'],
  | 'description'
  | 'iconEmoji'
  | 'iconColor'
  | 'avatarUrl'
  | 'archivedAt'
  | 'deletedAt'
  | 'purgeAfter'
>;
export type WorkspaceList = { items: WorkspaceSummary[]; lastWorkspaceId?: string };

export type Member = Strict<Schemas['MemberView'], 'email' | 'invitedBy' | 'username'>;
export type MemberPage = {
  items: Member[];
  nextCursor?: string;
  roleCounts: Record<Role, number>;
};

export type Invitation = Omit<
  Strict<Schemas['InvitationView'], 'respondedAt' | 'lastSentAt'>,
  'invitedBy'
> & {
  invitedBy?: { id: string; fullName?: string };
};
export type InvitationPage = { items: Invitation[]; nextCursor?: string };
export type WorkspaceBadge = Strict<
  Schemas['WorkspaceBadge'],
  'iconEmoji' | 'iconColor' | 'avatarUrl'
>;
export type InvitationPreview = Omit<
  Strict<Schemas['InvitationPreview'], 'workspace' | 'inviterName' | 'emailHint'>,
  'workspace'
> & { workspace?: WorkspaceBadge };
export type MyInvitation = {
  id: string;
  workspaceId: string;
  workspace: WorkspaceBadge;
  inviterName?: string;
  role: Role;
  createdAt: string;
  expiresAt: string;
};
export type AcceptedInvitation = Strict<Schemas['AcceptedInvitation']>;

export type AuditActor = Strict<Schemas['ActorRef'], 'fullName' | 'username'>;
export type AuditTarget = Strict<Schemas['TargetRef'], 'label' | 'id'>;
export type AuditEvent = {
  id: string;
  action: string;
  /** Absent for system events (expiry sweeps, purges). */
  actor?: AuditActor;
  target?: AuditTarget;
  createdAt: string;
  traceId?: string;
  metadata?: Record<string, unknown>;
};
export type AuditPage = { items: AuditEvent[]; nextCursor?: string };

export type AvatarUpload = Strict<Schemas['AvatarUploadResponse'], 'headers'>;
export type CreateWorkspaceInput = Schemas['CreateWorkspaceRequest'];
export type UpdateWorkspaceInput = Schemas['UpdateWorkspaceRequest'];

export type DocumentVisibility = NonNullable<Schemas['DocumentDetail']['visibility']>;
export type DocumentAccess = NonNullable<Schemas['DocumentDetail']['access']>;
export type DocumentPathItem = Strict<Schemas['PathItem'], 'iconEmoji'>;
export type DocumentDetail = Omit<
  Strict<Schemas['DocumentDetail'], 'parentId' | 'iconEmoji' | 'lastEditorId'>,
  'path'
> & { path: DocumentPathItem[] };
export type DocumentSummary = Strict<Schemas['DocumentSummary'], 'parentId' | 'iconEmoji'>;
export type BuiltInTemplate = Strict<Schemas['BuiltInTemplateSummary']>;
export type WorkspaceTemplate = Strict<Schemas['TemplateSummary'], 'iconEmoji'>;
export type TemplateList = { builtIn: BuiltInTemplate[]; workspace: WorkspaceTemplate[] };
export type SaveAsTemplateInput = Schemas['SaveAsTemplateRequest'];
export type DocumentPage = { items: DocumentSummary[]; nextCursor?: string };
export type TrashItem = Strict<Schemas['TrashItem'], 'iconEmoji'>;
export type TrashPage = { items: TrashItem[]; nextCursor?: string };
export type RecentItem = Strict<Schemas['RecentItem'], 'iconEmoji'>;
export type RecentList = { items: RecentItem[] };
export type CreateDocumentInput = Schemas['CreateDocumentRequest'];
export type UpdateDocumentInput = Schemas['UpdateDocumentRequest'];
export type MoveDocumentInput = Schemas['MoveDocumentRequest'];

export type DocumentPersonRef = Strict<Schemas['DocumentPersonRef'], 'fullName' | 'username'>;
export type GrantableAccess = Exclude<DocumentAccess, 'NONE' | 'MANAGE'>;
export type DocumentGrant = Omit<
  Strict<Schemas['GrantView'], 'fullName' | 'username'>,
  'access'
> & { access: GrantableAccess };
/** `grants` is present only for those who may share the page. */
export type DocumentAccessView = Omit<
  Strict<Schemas['AccessView'], 'grants'>,
  'owner' | 'grants'
> & { owner: DocumentPersonRef; grants?: DocumentGrant[] };
export type TransferResult = Strict<Schemas['TransferResult']>;
export type PrivateDocumentItem = Omit<
  Strict<Schemas['PrivateDocumentItem'], 'iconEmoji'>,
  'owner'
> & { owner: DocumentPersonRef };
export type PrivateDocumentPage = { items: PrivateDocumentItem[]; nextCursor?: string };

// ---- attachments (Phase 4 M7)
export type AttachmentView = Omit<
  Strict<Schemas['AttachmentView'], 'width' | 'height' | 'uploaderId'>,
  'kind'
> & { kind: 'IMAGE' | 'PDF' };
export type AttachmentList = { items: AttachmentView[] };
export type UploadTicket = Strict<Schemas['UploadTicket'], 'headers'>;
export type DownloadLink = Strict<Schemas['DownloadLink']>;
export type StorageUsage = Strict<Schemas['StorageUsage']>;
