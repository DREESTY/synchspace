import { ShieldAlert } from 'lucide-react';
import type { AuditEvent } from '@/lib/api/types';
import { describeAudit, isDenied } from '@/lib/workspaces/audit-format';
import { formatDateTime, relativeTime } from '@/lib/workspaces/model';
import { UserAvatar } from './avatars';

/** Compact activity line: avatar, "<actor> <description>", relative time. */
export function ActivityLine({ e }: { e: AuditEvent }) {
  const actor = e.actor?.fullName ?? (e.actor ? 'A former member' : 'SyncSpace');
  return (
    <li className="flex items-start gap-3 py-2.5">
      {isDenied(e.action) ? (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
          <ShieldAlert className="size-3.5" aria-hidden="true" />
        </span>
      ) : e.actor ? (
        <UserAvatar id={e.actor.id} name={e.actor.fullName} size="sm" />
      ) : (
        <span
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground"
          aria-hidden="true"
        >
          S
        </span>
      )}
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">{actor}</span>{' '}
        <span className="text-muted-foreground">{describeAudit(e)}</span>
      </p>
      <time
        dateTime={e.createdAt}
        title={formatDateTime(e.createdAt)}
        className="shrink-0 text-xs text-muted-foreground"
      >
        {relativeTime(e.createdAt)}
      </time>
    </li>
  );
}
