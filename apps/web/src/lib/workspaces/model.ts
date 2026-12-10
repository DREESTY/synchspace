import type { IconColor, InvitationStatus, Permission, Role, WorkspaceDetail } from '../api/types';

export const ROLE_LABEL: Record<Role, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  EDITOR: 'Editor',
  VIEWER: 'Viewer',
};

export const ROLE_DESCRIPTION: Record<Role, string> = {
  OWNER: 'Full control, including deletion and ownership transfer',
  ADMIN: 'Manages settings, members and invitations',
  EDITOR: 'Creates and edits content',
  VIEWER: 'Read-only access',
};

export const ROLE_ORDER: Role[] = ['OWNER', 'ADMIN', 'EDITOR', 'VIEWER'];

export const INVITATION_STATUS_LABEL: Record<InvitationStatus, string> = {
  PENDING: 'Pending',
  ACCEPTED: 'Accepted',
  REJECTED: 'Declined',
  REVOKED: 'Revoked',
  EXPIRED: 'Expired',
};

/** UI hint only: the backend re-checks every permission on every request. */
export function can(ws: Pick<WorkspaceDetail, 'permissions'> | undefined, p: Permission): boolean {
  return !!ws?.permissions.includes(p);
}

/**
 * Roles the caller may assign to an existing member, mirroring the backend policy
 * (only the owner grants or revokes ADMIN; OWNER is never assignable, use transfer).
 */
export function assignableRoles(myRole: Role): Exclude<Role, 'OWNER'>[] {
  if (myRole === 'OWNER') return ['ADMIN', 'EDITOR', 'VIEWER'];
  if (myRole === 'ADMIN') return ['EDITOR', 'VIEWER'];
  return [];
}

/** Whether the caller may change the role of / remove `target` (backend decides finally). */
export function canManageMember(myRole: Role, target: { role: Role; you: boolean }): boolean {
  if (target.you || target.role === 'OWNER') return false;
  if (myRole === 'OWNER') return true;
  return myRole === 'ADMIN' && target.role !== 'ADMIN';
}

export const ICON_COLORS: Record<IconColor, string> = {
  SLATE: 'oklch(0.55 0.03 260)',
  RED: 'oklch(0.6 0.19 25)',
  ORANGE: 'oklch(0.68 0.17 50)',
  AMBER: 'oklch(0.75 0.15 80)',
  GREEN: 'oklch(0.62 0.15 150)',
  TEAL: 'oklch(0.62 0.11 190)',
  SKY: 'oklch(0.66 0.13 230)',
  INDIGO: 'oklch(0.55 0.19 275)',
  VIOLET: 'oklch(0.58 0.2 300)',
  PINK: 'oklch(0.65 0.19 350)',
};

export const SLUG_PATTERN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{1,46})[a-z0-9]$/;
/** Mirrors backend Slugs.RESERVED (path segments the web app uses, confusing names). */
export const RESERVED_SLUGS = new Set(
  'api app w admin administrator settings invite invites invitation invitations new create login logout register signup signin auth status help support security billing workspaces workspace me account system root syncspace www static public null undefined'.split(
    ' ',
  ),
);

/** Client preview of the slug the server derives from a name (server has the final say). */
export function slugFromName(name: string): string {
  let s = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 44) s = s.slice(0, 44).replace(/-+$/, '');
  if (s.length < 3 || RESERVED_SLUGS.has(s)) s = s ? `${s}-workspace` : 'my-workspace';
  return s;
}

export function slugProblem(slug: string): string | null {
  if (slug.length < 3 || slug.length > 48) return 'Use 3–48 characters';
  if (!SLUG_PATTERN.test(slug))
    return 'Lowercase letters, digits and single hyphens; start and end with a letter or digit';
  if (RESERVED_SLUGS.has(slug)) return 'This address is reserved';
  return null;
}

export function initials(name: string | undefined | null): string {
  return (
    (name ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => [...p][0]!.toUpperCase())
      .join('') || '?'
  );
}

/** Stable hue per id so the same person always gets the same avatar color. */
export function hueFor(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

const rtf =
  typeof Intl !== 'undefined' ? new Intl.RelativeTimeFormat('en', { numeric: 'auto' }) : null;

export function relativeTime(iso: string, now = Date.now()): string {
  const diff = (Date.parse(iso) - now) / 1000;
  const abs = Math.abs(diff);
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] =
    abs < 45
      ? [0, 'second']
      : abs < 3600
        ? [Math.round(diff / 60), 'minute']
        : abs < 86400
          ? [Math.round(diff / 3600), 'hour']
          : abs < 86400 * 30
            ? [Math.round(diff / 86400), 'day']
            : abs < 86400 * 365
              ? [Math.round(diff / (86400 * 30)), 'month']
              : [Math.round(diff / (86400 * 365)), 'year'];
  if (unit === 'second') return 'just now';
  return rtf ? rtf.format(value, unit) : new Date(iso).toLocaleString();
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
