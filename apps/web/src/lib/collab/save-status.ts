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
  | 'unverified' // not connected: changes here may have been refused before, and that can't be read
  | 'cannot-save' // some changes here will never be saved (too large, or view-only now)
  | 'lost-access' // the server closed the page for us (access revoked, deleted)
  | 'signed-out'; // the session ended; the server won't take changes until sign-in

/**
 * Where changes not yet saved to the server stand on this device (Phase 6 M2). Shown next to the
 * server status, never instead of "Saved": being stored here is not being saved.
 */
export type LocalStatus =
  | 'off' // nothing is stored on this device (no IndexedDB here): keep the tab open
  | 'none' // nothing is waiting for the server
  | 'saving' // some changes made here are still being written to this device
  | 'stored' // every change waiting for the server is stored on this device
  | 'failed'; // storing on this device failed: some waiting changes exist only in this tab

/** How the page's local copy is doing (see DocPersistence). */
export type LocalInput = {
  mode: 'off' | 'opening' | 'active' | 'failed';
  /** Changes made here not yet confirmed stored on this device. */
  unstored: number;
};

export function deriveLocal(local: LocalInput, pending: number): LocalStatus {
  if (local.mode === 'off') return 'off';
  if (pending === 0) return 'none';
  if (local.mode === 'failed') return local.unstored > 0 ? 'failed' : 'stored';
  if (local.mode === 'opening' || local.unstored > 0) return 'saving';
  return 'stored';
}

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
  /**
   * Whether the changes waiting here were refused before could not be read on this device: they
   * are not sent until it can.
   */
  unverified?: boolean;
  /** The server treats the loaded connection as read-only (VIEW, COMMENT, or downgraded). */
  readOnly: boolean;
}

/** Why changes can't be saved, when the status is `cannot-save`. */
export type CannotSaveReason = 'too-large' | 'invalid-content' | 'read-only' | 'unverified';

/** Statuses in which unsaved changes may still reach the server (keep the tab open). */
export function canStillSave(status: SaveStatus): boolean {
  return ['connecting', 'saving', 'offline', 'reconnecting', 'error', 'unverified'].includes(
    status,
  );
}

export function deriveStatus(i: StatusInput): SaveStatus {
  if (i.closed) return 'lost-access';
  if (i.signedOut) return 'signed-out';
  if (i.tooLarge || i.invalidContent) return 'cannot-save';
  if (i.unverified) return 'unverified';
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
  local: LocalStatus = 'off',
  localError?: string | null,
  /** Where edits that will never be saved are kept (Phase 6 M4). */
  kept?: 'saving' | 'device' | 'tab',
): { label: string; detail: string } {
  const changes = `${pending} change${pending === 1 ? '' : 's'}`;
  const waiting =
    pending > 0 && ['connecting', 'saving', 'offline', 'reconnecting', 'error'].includes(status);
  // Storing on this device failed while changes wait for the server: that comes first.
  if (waiting && local === 'failed') {
    const reason =
      localError === 'quota'
        ? 'storage on this device is full'
        : 'storage on this device is unavailable';
    const sync =
      status === 'saving'
        ? 'They are being sent to the server now.'
        : status === 'offline'
          ? 'They are sent when you are back online.'
          : 'They are sent once reconnected.';
    return {
      label: 'Storage failed',
      detail: `Changes couldn't be stored on this device (${reason}). ${changes} not saved to the server yet: keep this tab open. ${sync}`,
    };
  }
  const where =
    local === 'stored'
      ? 'stored on this device'
      : local === 'saving'
        ? 'saving on this device…'
        : null;
  const keep =
    local === 'stored'
      ? `${changes} stored on this device, not saved to the server yet.`
      : local === 'saving'
        ? `${changes} being stored on this device, not saved to the server yet.`
        : `${changes} not saved yet. Keep this tab open:`;
  switch (status) {
    case 'connecting':
      return pending && where
        ? { label: `Connecting · ${where}`, detail: `${keep} They are sent once connected.` }
        : { label: 'Connecting…', detail: 'Opening the page.' };
    case 'saving':
      return {
        label: 'Syncing…',
        detail: `${changes} on the way to the server.${local === 'stored' ? ' They are stored on this device meanwhile.' : ''}`,
      };
    case 'saved':
      return { label: 'Saved', detail: 'Every change is saved to the server.' };
    case 'offline':
      if (!pending)
        return {
          label: 'Offline',
          detail: 'You are offline. Changes you make are sent when you are back online.',
        };
      return where
        ? { label: `Offline · ${where}`, detail: `${keep} They are sent when you are back online.` }
        : { label: 'Offline', detail: `${keep} they are sent when you are back online.` };
    case 'reconnecting':
      if (!pending) return { label: 'Reconnecting…', detail: 'Trying to reach the server again.' };
      return where
        ? { label: `Reconnecting · ${where}`, detail: `${keep} They are sent once reconnected.` }
        : { label: 'Reconnecting…', detail: `${keep} they are sent once reconnected.` };
    case 'error':
      return {
        label: 'Sync failed',
        detail: pending
          ? `${changes} not saved to the server yet. Still retrying; ${local === 'stored' ? 'they are stored on this device.' : 'keep this tab open.'}`
          : 'Something went wrong while saving.',
      };
    case 'unverified':
      return {
        label: 'Not sent',
        detail: `This device can't check whether ${changes} made here had been refused before, so nothing is sent. ${
          local === 'stored' ? 'They are stored on this device.' : 'Keep this tab open.'
        }`,
      };
    case 'cannot-save': {
      const lost = pending
        ? `${changes} couldn't be saved and won't be. ${
            kept === 'device'
              ? 'They are set aside on this device for you to copy.'
              : 'Copy anything you need before leaving this page.'
          }`
        : 'Changes here are not saved.';
      if (why === 'too-large')
        return { label: 'Not saved', detail: `The page is over its size limit. ${lost}` };
      if (why === 'invalid-content')
        return {
          label: 'Not saved',
          detail: `The server refused a change it can't store safely. Reload the page to keep editing. ${lost}`,
        };
      if (why === 'unverified')
        return {
          label: 'Not saved',
          detail: `It couldn't be checked whether these edits had been refused before. ${lost}`,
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
      return {
        label: 'Signed out',
        detail:
          pending && local === 'stored'
            ? `Sign in again to keep editing. ${changes} stored on this device are sent after you sign in.`
            : 'Sign in again to keep editing.',
      };
  }
}
