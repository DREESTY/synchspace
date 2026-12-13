/**
 * What the editor tells the user about their changes (PHASE_4_PLAN M6, ARCHITECTURE §5, the online
 * subset). "Saved" means one thing only: the server committed every change made here to the
 * database and said so with a `persisted` acknowledgement covering it. Being connected, or the
 * server having merely received a change, is not "Saved".
 */
export type SaveStatus =
  | 'connecting' // first connection, nothing loaded yet
  | 'saving' // connected; some local changes not yet acknowledged as committed
  | 'saved' // connected; every local change acknowledged as committed
  | 'offline' // the browser reports no network
  | 'reconnecting' // was connected, the connection dropped; retrying
  | 'error' // connected, but changes have waited too long; still retrying
  | 'cannot-save' // some changes here will never be saved (too large, or view-only now)
  | 'lost-access' // the server closed the page for us (access revoked, deleted)
  | 'signed-out'; // the session ended; the server won't take changes until sign-in

/** Server close reasons after which the page must not reconnect (ARCHITECTURE §4a). */
export const TERMINAL_CLOSE_REASONS = ['access-revoked', 'not-found', 'document-deleted'] as const;
export type TerminalCloseReason = (typeof TERMINAL_CLOSE_REASONS)[number];

export interface StatusInput {
  /** The browser's `navigator.onLine`. */
  online: boolean;
  /** Authenticated and the initial sync done on the current socket. */
  connected: boolean;
  /** Has been connected at least once (so a drop is a reconnect, not a first connect). */
  everConnected: boolean;
  /** Local changes not yet covered by a `persisted` acknowledgement. */
  pending: number;
  /** Pending changes have waited longer than the stall limit while connected. */
  stalled: boolean;
  /** The page was closed for good by the server. */
  closed: TerminalCloseReason | undefined;
  /** The session ended (sign-out elsewhere, refresh refused). */
  signedOut: boolean;
  /** A change was refused as too large: retrying would refuse it again. */
  tooLarge: boolean;
  /**
   * A change was refused by the server's content rules (M8, close 4422): this editor wrote
   * something no honest editor writes, so resending it would be refused again.
   */
  invalidContent?: boolean;
  /** The server treats the loaded connection as read-only (VIEW, COMMENT, or downgraded). */
  readOnly: boolean;
}

/** Why changes can't be saved, when the status is `cannot-save`. */
export type CannotSaveReason = 'too-large' | 'invalid-content' | 'read-only';

/** Statuses in which unsaved changes may still reach the server (keep the tab open). */
export function canStillSave(status: SaveStatus): boolean {
  return ['connecting', 'saving', 'offline', 'reconnecting', 'error'].includes(status);
}

export function deriveStatus(i: StatusInput): SaveStatus {
  if (i.closed) return 'lost-access';
  if (i.signedOut) return 'signed-out';
  if (i.tooLarge || i.invalidContent) return 'cannot-save';
  // Writes of a read-only connection are dropped: waiting changes will not be saved.
  if (i.readOnly && i.pending > 0) return 'cannot-save';
  if (!i.online) return 'offline';
  if (!i.connected) return i.everConnected ? 'reconnecting' : 'connecting';
  if (i.pending > 0) return i.stalled ? 'error' : 'saving';
  return 'saved';
}

/** Short label and longer explanation for each status (UI copy in one place). */
export function describeStatus(
  status: SaveStatus,
  pending: number,
  closed?: TerminalCloseReason,
  why?: CannotSaveReason,
): { label: string; detail: string } {
  const changes = `${pending} change${pending === 1 ? '' : 's'}`;
  switch (status) {
    case 'connecting':
      return { label: 'Connecting…', detail: 'Opening the page.' };
    case 'saving':
      return { label: 'Saving…', detail: `${changes} on the way to the server.` };
    case 'saved':
      return { label: 'Saved', detail: 'Every change is stored on the server.' };
    case 'offline':
      return {
        label: 'Offline',
        detail: pending
          ? `${changes} not saved yet. Keep this tab open: they are sent when you are back online.`
          : 'You are offline. Changes you make are sent when you are back online.',
      };
    case 'reconnecting':
      return {
        label: 'Reconnecting…',
        detail: pending
          ? `${changes} not saved yet. Keep this tab open: they are sent once reconnected.`
          : 'Trying to reach the server again.',
      };
    case 'error':
      return {
        label: 'Not saved',
        detail: pending
          ? `${changes} not saved yet. Still retrying; keep this tab open.`
          : 'Something went wrong while saving.',
      };
    case 'cannot-save': {
      const lost = pending
        ? `${changes} couldn't be saved and won't be. Copy anything you need before leaving this page.`
        : 'Changes here are not saved.';
      if (why === 'too-large')
        return { label: 'Not saved', detail: `The page is over its size limit. ${lost}` };
      if (why === 'invalid-content')
        return {
          label: 'Not saved',
          detail: `The server refused a change it can't store safely. Reload the page to keep editing. ${lost}`,
        };
      return { label: 'Not saved', detail: `Your access changed to view only. ${lost}` };
    }
    case 'lost-access':
      return closed === 'document-deleted'
        ? { label: 'Page deleted', detail: 'This page was deleted.' }
        : {
            label: 'No access',
            detail: "You don't have access to this page anymore.",
          };
    case 'signed-out':
      return { label: 'Signed out', detail: 'Sign in again to keep editing.' };
  }
}
