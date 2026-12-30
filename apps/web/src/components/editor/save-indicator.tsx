'use client';

import { AlertTriangle, Check, CloudOff, Loader2, Lock, LogOut, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/cn';
import {
  type CannotSaveReason,
  describeStatus,
  type LocalStatus,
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
  unverified: AlertTriangle,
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
  unverified: 'text-danger',
  'cannot-save': 'text-danger',
  'lost-access': 'text-danger',
  'signed-out': 'text-danger',
};

/**
 * The save state, announced politely to screen readers when it changes. "Saved" appears only when
 * the server has confirmed every change made here as committed (see `deriveStatus`); whether
 * waiting changes are stored on this device is shown beside it (`data-local`, Phase 6 M2).
 */
export function SaveIndicator({
  status,
  pending,
  closed,
  why,
  local = 'off',
  localError = null,
  kept,
}: {
  status: SaveStatus;
  pending: number;
  closed?: TerminalCloseReason | undefined;
  why?: CannotSaveReason | undefined;
  local?: LocalStatus;
  localError?: string | null;
  kept?: 'saving' | 'device' | 'tab' | undefined;
}) {
  const { label, detail } = describeStatus(status, pending, closed, why, local, localError, kept);
  const storageFailed = label === 'Storage failed';
  const Icon = storageFailed ? AlertTriangle : ICON[status];
  const spinning = status === 'connecting' || status === 'saving' || status === 'reconnecting';
  return (
    <p
      role="status"
      aria-live="polite"
      data-status={status}
      data-local={local}
      title={detail}
      className={cn(
        'flex shrink-0 items-center gap-1.5 text-xs font-medium',
        storageFailed ? 'text-danger' : TONE[status],
      )}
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
