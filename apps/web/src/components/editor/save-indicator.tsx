'use client';

import { AlertTriangle, Check, CloudOff, Loader2, Lock, LogOut, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/cn';
import {
  type CannotSaveReason,
  describeStatus,
  type SaveStatus,
  type TerminalCloseReason,
} from '@/lib/collab/save-status';

const ICON: Record<SaveStatus, typeof Check> = {
  connecting: Loader2,
  saving: Loader2,
  saved: Check,
  offline: CloudOff,
  reconnecting: RefreshCw,
  error: AlertTriangle,
  'cannot-save': AlertTriangle,
  'lost-access': Lock,
  'signed-out': LogOut,
};

const TONE: Record<SaveStatus, string> = {
  connecting: 'text-muted-foreground',
  saving: 'text-muted-foreground',
  saved: 'text-success',
  offline: 'text-warning',
  reconnecting: 'text-warning',
  error: 'text-danger',
  'cannot-save': 'text-danger',
  'lost-access': 'text-danger',
  'signed-out': 'text-danger',
};

/**
 * The save state, announced politely to screen readers when it changes. "Saved" appears only when
 * the server has confirmed every change made here as committed (see `deriveStatus`).
 */
export function SaveIndicator({
  status,
  pending,
  closed,
  why,
}: {
  status: SaveStatus;
  pending: number;
  closed?: TerminalCloseReason | undefined;
  why?: CannotSaveReason | undefined;
}) {
  const { label, detail } = describeStatus(status, pending, closed, why);
  const Icon = ICON[status];
  const spinning = status === 'connecting' || status === 'saving' || status === 'reconnecting';
  return (
    <p
      role="status"
      aria-live="polite"
      data-status={status}
      title={detail}
      className={cn('flex shrink-0 items-center gap-1.5 text-xs font-medium', TONE[status])}
    >
      <Icon
        className={cn('size-3.5', spinning && 'animate-spin motion-reduce:animate-none')}
        aria-hidden="true"
      />
      <span>{label}</span>
      <span className="sr-only">. {detail}</span>
    </p>
  );
}
