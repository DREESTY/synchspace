import type { AuditEvent, Role } from '../api/types';
import { ROLE_LABEL } from './model';

export const AUDIT_CATEGORIES = [
  { value: 'workspace', label: 'Workspace' },
  { value: 'member', label: 'Members' },
  { value: 'invitation', label: 'Invitations' },
  { value: 'document', label: 'Pages' },
  { value: 'attachment', label: 'Files' },
] as const;

/** Targets the history can be narrowed to (the API's `targetType`). */
export const AUDIT_TARGET_LABEL: Record<string, string> = {
  WORKSPACE: 'workspace',
  USER: 'member',
  INVITATION: 'invitation',
  DOCUMENT: 'page',
  ATTACHMENT: 'file',
};

/** Every action the backend records (API_DOCUMENTATION.md, "Audit history"). */
export const AUDIT_ACTIONS: Record<string, string> = {
  'workspace.created': 'Workspace created',
  'workspace.updated': 'Details updated',
  'workspace.settings_changed': 'Settings changed',
  'workspace.avatar_changed': 'Avatar changed',
  'workspace.avatar_removed': 'Avatar removed',
  'workspace.archived': 'Archived',
  'workspace.restored': 'Restored',
  'workspace.deleted': 'Deleted',
  'workspace.purged': 'Purged',
  'workspace.ownership_transferred': 'Ownership transferred',
  'workspace.permission_denied': 'Permission denied',
  'workspace.delete_denied': 'Delete refused',
  'workspace.ownership_transfer_denied': 'Transfer refused',
  'member.joined': 'Member joined',
  'member.left': 'Member left',
  'member.removed': 'Member removed',
  'member.role_changed': 'Role changed',
  'member.role_change_denied': 'Role change refused',
  'member.remove_denied': 'Removal refused',
  'invitation.created': 'Invitation sent',
  'invitation.resent': 'Invitation resent',
  'invitation.revoked': 'Invitation revoked',
  'invitation.accepted': 'Invitation accepted',
  'invitation.rejected': 'Invitation declined',
  'invitation.expired': 'Invitation expired',
  'document.created': 'Page created',
  'document.updated': 'Page updated',
  'document.moved': 'Page moved',
  'document.trashed': 'Page trashed',
  'document.restored': 'Page restored',
  'document.purged': 'Page deleted',
  'document.action_denied': 'Page action refused',
  'document.access_granted': 'Page shared',
  'document.access_changed': 'Page access changed',
  'document.access_revoked': 'Page access removed',
  'document.visibility_changed': 'Page visibility changed',
  'document.owner_transferred': 'Page owner changed',
  'attachment.uploaded': 'File uploaded',
  'attachment.deleted': 'File deleted',
};

export function isDenied(action: string): boolean {
  return action.endsWith('_denied');
}

const role = (r: unknown) =>
  typeof r === 'string' && r in ROLE_LABEL ? ROLE_LABEL[r as Role].toLowerCase() : String(r ?? '');

const FIELD_LABEL: Record<string, string> = {
  name: 'name',
  slug: 'address',
  description: 'description',
  icon: 'icon',
  adminsCanInvite: 'admins can invite',
  allowedEmailDomains: 'allowed email domains',
  invitationExpiryDays: 'invitation expiry',
  defaultInviteRole: 'default invite role',
};

export function fieldLabel(key: string): string {
  return FIELD_LABEL[key] ?? key;
}

/** One-line description, without the actor (rendered separately). */
export function describeAudit(e: AuditEvent): string {
  const m = e.metadata ?? {};
  const t = e.target?.label ?? 'someone';
  const changes = (m.changes ?? {}) as Record<string, unknown>;
  const changed = Object.keys(changes).map(fieldLabel);
  switch (e.action) {
    case 'workspace.created':
      return 'created the workspace';
    case 'workspace.updated':
      return changed.length ? `updated the ${changed.join(', ')}` : 'updated the workspace';
    case 'workspace.settings_changed':
      return changed.length ? `changed ${changed.join(', ')}` : 'changed workspace settings';
    case 'workspace.avatar_changed':
      return 'changed the workspace image';
    case 'workspace.avatar_removed':
      return 'removed the workspace image';
    case 'workspace.archived':
      return 'archived the workspace';
    case 'workspace.restored':
      return 'restored the workspace';
    case 'workspace.deleted':
      return 'deleted the workspace';
    case 'workspace.purged':
      return 'permanently purged the workspace';
    case 'workspace.ownership_transferred':
      return `transferred ownership to ${t}`;
    case 'workspace.permission_denied':
      return `was refused: missing ${String(m.permission ?? 'permission')
        .toLowerCase()
        .replace(/_/g, ' ')}`;
    case 'workspace.delete_denied':
      return 'tried to delete the workspace (wrong password)';
    case 'workspace.ownership_transfer_denied':
      return `tried to transfer ownership to ${t} (wrong password)`;
    case 'member.joined':
      return m.role ? `joined as ${role(m.role)}` : 'joined';
    case 'member.left':
      return 'left the workspace';
    case 'member.removed':
      return `removed ${t}`;
    case 'member.role_changed':
      return `changed ${t}'s role from ${role(m.from)} to ${role(m.to)}`;
    case 'member.role_change_denied':
      return `was refused changing ${t}'s role${m.to ? ` to ${role(m.to)}` : ''}`;
    case 'member.remove_denied':
      return `was refused removing ${t}`;
    case 'invitation.created':
      return `invited ${t}${m.role ? ` as ${role(m.role)}` : ''}`;
    case 'invitation.resent':
      return `resent the invitation to ${t}`;
    case 'invitation.revoked':
      return `revoked the invitation to ${t}`;
    case 'invitation.accepted':
      return `accepted the invitation${m.role ? ` as ${role(m.role)}` : ''}`;
    case 'invitation.rejected':
      return 'declined the invitation';
    case 'invitation.expired':
      return `invitation to ${t} expired`;
    // Page titles are never in the audit log (a private page's title is not for admins to read).
    case 'document.created':
      return createdPage(m);
    case 'document.updated':
      return Array.isArray(m.fields) && m.fields.length
        ? `changed a page's ${(m.fields as string[]).map((f) => (f === 'iconEmoji' ? 'icon' : f)).join(', ')}`
        : 'updated a page';
    case 'document.moved':
      return 'moved a page';
    case 'document.trashed':
      return countPages('moved', m.count, 'to the trash');
    case 'document.restored':
      return countPages('restored', m.count, 'from the trash');
    case 'document.purged':
      return m.reason === 'retention'
        ? countPages('deleted', m.count, 'after 30 days in the trash')
        : countPages('permanently deleted', m.count, '');
    case 'document.access_granted':
      return `shared a page${m.access ? ` (${accessLabel(m.access)})` : ''}`;
    case 'document.access_changed':
      return `changed someone's access to a page${m.from && m.access ? ` from ${accessLabel(m.from)} to ${accessLabel(m.access)}` : ''}`;
    case 'document.access_revoked':
      return "removed someone's access to a page";
    case 'document.visibility_changed':
      return m.to === 'PRIVATE' ? 'made a page private' : 'shared a page with the workspace';
    case 'document.owner_transferred':
      return 'handed a page to a new owner';
    case 'document.action_denied':
      return `was refused: ${String(m.action ?? 'a page action')}`;
    // File names are never in the audit log either (on a private page they are content).
    case 'attachment.uploaded':
      return `uploaded ${fileKind(m.type)} to a page${sizeSuffix(m.bytes)}`;
    case 'attachment.deleted':
      return `deleted ${fileKind(m.type)} from a page`;
    default:
      return e.action;
  }
}

/** Where a new page's content came from (`source`, M8), without naming the page. */
function createdPage(m: Record<string, unknown>): string {
  const page = m.visibility === 'PRIVATE' ? 'a private page' : 'a page';
  if (m.template === true) return `saved ${page} as a template`;
  switch (m.source) {
    case 'BUILT_IN_TEMPLATE':
      return `created ${page} from a built-in template`;
    case 'TEMPLATE':
      return `created ${page} from a workspace template`;
    case 'DUPLICATE':
      return `duplicated ${page}`;
    default:
      return `created ${page}`;
  }
}

function fileKind(type: unknown): string {
  if (typeof type !== 'string') return 'a file';
  if (type === 'application/pdf') return 'a PDF';
  return type.startsWith('image/') ? 'an image' : 'a file';
}

function sizeSuffix(bytes: unknown): string {
  if (typeof bytes !== 'number' || bytes < 0) return '';
  if (bytes < 1024) return ` (${bytes} B)`;
  if (bytes < 1024 * 1024) return ` (${(bytes / 1024).toFixed(1)} KB)`;
  return ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
}

/** How a target is shown: its label, or what it is when it has none (pages and files never do). */
export function targetText(
  target: { type: string; label?: string | null } | null | undefined,
): string {
  if (!target) return '—';
  return target.label ?? AUDIT_TARGET_LABEL[target.type] ?? target.type.toLowerCase();
}

function accessLabel(a: unknown): string {
  return String(a).toLowerCase();
}

function countPages(verb: string, count: unknown, rest: string): string {
  const n = typeof count === 'number' ? count : 1;
  return `${verb} ${n === 1 ? 'a page' : `${n} pages`}${rest ? ` ${rest}` : ''}`;
}

/** Display text for one side of a {from, to} pair. */
export function displayValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.length ? v.map(displayValue).join(', ') : 'None';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('emoji' in o || 'color' in o)
      return (
        [o.emoji, typeof o.color === 'string' ? o.color.toLowerCase() : null]
          .filter(Boolean)
          .join(' ') || '—'
      );
    return JSON.stringify(v);
  }
  if (typeof v === 'string' && v in ROLE_LABEL) return ROLE_LABEL[v as Role];
  return String(v);
}

export interface Change {
  field: string;
  from: string;
  to: string;
}

/** {from,to} pairs found in an event's metadata (top level or under `changes`). */
export function auditChanges(e: AuditEvent): Change[] {
  const m = e.metadata ?? {};
  const out: Change[] = [];
  const pair = (v: unknown): v is { from: unknown; to: unknown } =>
    !!v && typeof v === 'object' && 'from' in (v as object) && 'to' in (v as object);
  const changes = m.changes;
  if (changes && typeof changes === 'object') {
    for (const [k, v] of Object.entries(changes as Record<string, unknown>)) {
      if (pair(v))
        out.push({ field: fieldLabel(k), from: displayValue(v.from), to: displayValue(v.to) });
    }
  }
  if (e.action === 'member.role_changed' && 'from' in m && 'to' in m) {
    out.push({ field: 'role', from: displayValue(m.from), to: displayValue(m.to) });
  }
  return out;
}
