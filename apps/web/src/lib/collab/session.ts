import { HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider';
import { isCaretCursor, reconnectDelayMs } from '@syncspace/shared';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import * as Y from 'yjs';
import { refreshSession, subscribe as onAuthBroadcast } from '../auth/session';
import { getAccessToken, isExpiring, onAccessTokenChange } from '../auth/token-store';
import {
  DocPersistence,
  type Kept,
  LOCAL_RESTORE_ORIGIN,
  type RefusalCheck,
} from '../local/doc-persistence';
import { type Entry as HeldEntry, heldEdits, HeldOrigin } from '../local/held-edits';
import type { LocalStoreError } from '../local/idb';
import { localData } from '../local/local-data';
import {
  editsOf,
  recover,
  type RecoveredContent,
  type RefusalReason,
  standsOn,
  union,
} from '../local/refused';
import { announceSetAside } from '../local/set-aside';
import { tabSetAside } from '../local/tab-set-aside';
import { canClaim, claimEdits, TabSync } from '../local/tab-sync';
import { decodeAck, type LocalUserStore } from '../local/user-store';
import { AckTracker, type Edit, merge } from './ack-tracker';
import { PageProvider } from './page-provider';
import { guardRootContent, ROOT_CLEANUP } from './root-guard';
import {
  canStillSave,
  type CannotSaveReason,
  deriveLocal,
  deriveStatus,
  type LocalStatus,
  type SaveStatus,
  TERMINAL_CLOSE_REASONS,
  type TerminalCloseReason,
} from './save-status';
import { contains, Submissions } from './submissions';

/** Where the collaboration server listens. Same host as the page by default (port 1234 in dev). */
export function collabUrl(): string {
  const configured = process.env.NEXT_PUBLIC_COLLAB_URL;
  if (configured) return configured;
  if (typeof window === 'undefined') return 'ws://localhost:1234';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.hostname}:1234`;
}

/** The room of a page (ARCHITECTURE §4a, "Rooms"). */
export function roomName(workspaceId: string, documentId: string): string {
  return `ws:${workspaceId.toLowerCase()}:doc:${documentId.toLowerCase()}`;
}

/** Pending changes older than this while connected are shown as "Not saved" (still retrying). */
export const STALL_MS = 15_000;
/** Refresh the access token when it expires within this (the server asks 60 s ahead). */
const TOKEN_LEAD_MS = 90_000;
/**
 * A connection that makes no progress through its handshake for this long is dropped and retried.
 * A socket can open and then never answer (a half-open connection, a stuck proxy, a server that
 * died mid-handshake); the provider then reports it connected but waits for the first message
 * forever, as its own liveness check only covers sockets that have spoken.
 *
 * The handshake has two steps, and each gets this long (Phase 5 M6): until the server
 * authenticates the page (its authorize call to the backend is bounded at 5 s by
 * `COLLAB_AUTHORIZE_TIMEOUT_MS`, after which it answers `unavailable`), then until the content is
 * synced (the document load, and catching up with other instances). A server that is slow but
 * answering therefore isn't cut off in the middle of loading. A deliberate wait before retrying
 * (below) doesn't count either.
 */
export const CONNECT_TIMEOUT_MS = 15_000;
/**
 * How long the page's local copy may take to read before connecting anyway (Phase 6 M2). Past
 * it, the copy is not applied in this session (it stays stored, and is sent the next time): once
 * attached, applying it would send it all as one new change.
 */
export const LOCAL_RESTORE_TIMEOUT_MS = 5_000;
/** Consecutive authentication refusals before giving up as signed out. */
const MAX_AUTH_FAILURES = 3;
/** Reading which edits were refused before is tried again after these waits, then held. */
export const REFUSAL_RETRY_MS = [250, 1_000];
/** With unsaved edits that can't be checked, nothing connects; the check is repeated this often. */
export const RECHECK_MS = 15_000;
/** After syncing, edits wait at most this long for the server to ask what it lacks. */
const SETTLE_MS = 1_000;
/** Wait before re-sending a token after a refusal, per failure so far (ms). */
const REAUTH_DELAY_MS = 500;

export interface CollabSnapshot {
  status: SaveStatus;
  /** Local changes not yet acknowledged as committed. */
  pending: number;
  /** The server treats this connection as read-only (VIEW or COMMENT). */
  readOnly: boolean;
  /** The current page content has arrived at least once. */
  loaded: boolean;
  closed: TerminalCloseReason | undefined;
  /** Why changes can't be saved, when the status is `cannot-save`. */
  why: CannotSaveReason | undefined;
  /** Where changes waiting for the server stand on this device (Phase 6 M2). */
  local: LocalStatus;
  /** Why storing on this device failed, when `local` is `failed` (an error kind). */
  localError: string | null;
  /** This device's copy of the page was shown before the server's (refresh, tab reopened). */
  restored: boolean;
  /** Edits made here that the server will never take (Phase 6 M4); nothing sends them again. */
  refused: RefusedEdits | undefined;
  /**
   * The unsaved edits here, while this device can't read whether they were refused before: the
   * page doesn't connect, so they aren't sent.
   */
  unverified: RecoveredContent | undefined;
  /** This session ended, and everything typed in it is stored: the page goes on in a new one. */
  superseded: boolean;
}

export interface RefusedEdits {
  reason: RefusalReason;
  /** The user's own text in them. */
  content: RecoveredContent;
  /** `device`: set aside on this device; `tab`: it couldn't be, they are only in this tab. */
  kept: 'saving' | 'device' | 'tab';
}

export interface CollabSessionOptions {
  workspaceId: string;
  documentId: string;
  /** Stored with this device's copy, for its owner to recognise refused edits by (M4). */
  title?: string;
  /** Our own presence: the server stamps the real user id over it anyway. */
  userId: string;
  color: string;
  url?: string;
  /** Tests: a WebSocket implementation. */
  WebSocketPolyfill?: unknown;
  /** Tests: the random source of the retry delays. */
  random?: () => number;
  /**
   * This user's local store (Phase 6 M2); null: nothing is stored on this device. Defaults to
   * the signed-in user's store where the browser has IndexedDB.
   */
  localStore?: Promise<LocalUserStore | null> | null;
  /**
   * Open the server's page only: nothing kept on this device or in this tab is applied, and
   * nothing is stored. For edits that could neither be checked nor put away.
   */
  withoutLocalCopy?: boolean;
}

const live = new Set<CollabSession>();

/**
 * Some page (open, or closed with changes still on their way) holds changes the server hasn't
 * confirmed and still could: the sign-out guard. Changes that can never be saved (access lost,
 * view only, too large, signed out) don't count: staying wouldn't save them, and the page says so.
 */
export function hasUnsavedChanges(): boolean {
  for (const s of live) if (s.holdsSaveableChanges()) return true;
  return false;
}

/** This tab has the page open (or still saving): the server tells its connection what happens. */
export function isPageOpen(documentId: string): boolean {
  for (const s of live) if (s.isFor(documentId)) return true;
  return false;
}

/**
 * One open page's connection to the collaboration server: the Yjs document, the Hocuspocus
 * provider, and the truth about what has been saved.
 *
 * - **Authentication:** the access token goes in the auth message (never the URL); it is refreshed
 *   through `refreshSession()` (one refresh in flight, Web Locks across tabs) before it expires,
 *   when the server asks, and after `unauthenticated`/`token-expired`: then the token is sent
 *   again on the same socket (the server closes one page, not the socket), and a session that
 *   cannot be refreshed stops as signed out.
 * - **Identity (Phase 6 M3):** the session is one user's. When that user's session ends in this
 *   browser, or another user's begins, it stops: it never connects with anyone else's token. Edits
 *   the server hasn't confirmed are stored on this device first, or held in memory for their user.
 * - **Closing:** after `access-revoked`, `not-found` or `document-deleted` it stops for good (no
 *   silent reconnect); after `too-large` and `invalid-content` it stops too (resending would be refused again).
 *   Otherwise it reconnects with backoff, and at once when the browser comes back online.
 * - **Saving:** see `AckTracker` and `deriveStatus`.
 * - **Refused edits (Phase 6 M4):** when access ends or the server won't take the edits made here,
 *   the session stops for good and they are set aside for their owner. The document holding them
 *   never connects again, and neither does any other tab's that holds the same edits: that is
 *   checked before every handshake. The page starts afresh, from the server, in a new session.
 *   When it can't be checked (the record can't be read), the page doesn't connect: the edits stay
 *   here, unsent, until it can or their owner sets them aside.
 * - **Other tabs (Phase 6 M5):** see `TabSync`. What this tab takes over from another one, it owes
 *   the server too.
 * - **Sending (Phase 6 M5):** the page shown (`doc`) and the page as the server has it (`remote`)
 *   are two documents. The provider only knows the second, so nothing unconfirmed can go out with
 *   a handshake or a retry. Unconfirmed edits go out through `Submissions`, those of one session at
 *   a time: a refusal is then about exactly what was sent, and other tabs' edits weren't in it.
 * - **Read-only:** from the server's answer (`readonly` scope, `access` messages), not from what
 *   the page thinks the user may do; the server drops a read-only connection's writes anyway.
 *
 * Exposes an immutable snapshot for `useSyncExternalStore`.
 */
export class CollabSession {
  readonly doc = new Y.Doc();
  readonly provider: PageProvider;
  /** The page as the server has it, and nothing it hasn't sent or taken: the provider's document. */
  private readonly remote = new Y.Doc();
  /** The server's text, read from this device, that builds on edits it hasn't confirmed. */
  private later: Uint8Array[] = [];
  private readonly submissions: Submissions;
  /** Whose edits are typed here (`Edit.by`). */
  private readonly id = crypto.getRandomValues(new Uint32Array(3)).join('-');
  /** After a handshake: the server's question what it lacks, and its answer to ours, are due. */
  private settling = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** What it lacks is on its way, unanswered. */
  private relaying = false;
  /** Something of the server's page may have to go back to it, before any edit does. */
  private resync = false;
  private lastAck: string | null = null;
  private readonly socket: HocuspocusProviderWebsocket;
  private readonly tracker: AckTracker;
  /** This page's copy on this device; null where nothing is stored (no IndexedDB). */
  private readonly persistence: DocPersistence | null;
  /** The other tabs that have this page open; null where nothing is stored to share. */
  private readonly tabs: TabSync | null;
  private restored = false;
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: Array<() => void> = [];
  private snapshot: CollabSnapshot;

  private connected = false;
  private everConnected = false;
  private loaded = false;
  private readOnly = true; // until the server says otherwise
  private closed: TerminalCloseReason | undefined;
  private signedOut = false;
  private tooLarge = false;
  private invalidContent = false;
  /** Edits made here were dropped by the server because the page is view only now. */
  private viewOnly = false;
  /** This session may hold edits the user made: it could write once, or restored unsaved ones. */
  private mayOwe = false;
  private refused: RefusedEdits | undefined;
  private unverified: RecoveredContent | undefined;
  private recheckTimer: ReturnType<typeof setTimeout> | undefined;
  private rechecking = false;
  /** Edits here that come from an earlier session of this tab. */
  private inherited: HeldEntry | undefined;
  /** Counts handshakes, so one still checking gives way to a newer one. */
  private handshake = 0;
  private readonly startedAt = Date.now();
  private stopped = false;
  private superseded = false;
  /** This session gives way to a new one: its refusal has been dealt with. */
  private startingOver = false;
  private forceRefresh = false;
  private authFailures = 0;
  /** One refusal arrives up to three times (auth answer, CLOSE message, socket close). */
  private refusalCounted = false;
  private reauthTimer: ReturnType<typeof setTimeout> | undefined;
  private connectingSince: number | undefined;
  /**
   * Handshakes that failed in a row (timed out, or refused as `unavailable`), since the content
   * last synced: how long the next try waits ({@link reconnectDelayMs}, Phase 5 M6).
   */
  private handshakeFailures = 0;
  /** A handshake refused as `unavailable`, tried again on the same socket when this fires. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly random: () => number;
  private released = false;
  private destroyed = false;
  private online = typeof navigator === 'undefined' ? true : navigator.onLine;

  private readonly who: {
    userId: string;
    workspaceId: string;
    documentId: string;
    title: string | null;
  };

  constructor(opts: CollabSessionOptions) {
    this.who = {
      userId: opts.userId,
      workspaceId: opts.workspaceId,
      documentId: opts.documentId,
      title: opts.title ?? null,
    };
    this.random = opts.random ?? Math.random;
    this.socket = new HocuspocusProviderWebsocket({
      url: opts.url ?? collabUrl(),
      // Exponential backoff with jitter, 1 s to 30 s (ARCHITECTURE §5).
      delay: 1000,
      factor: 2,
      minDelay: 1000,
      maxDelay: 30_000,
      jitter: true,
      maxAttempts: 0,
      ...(opts.WebSocketPolyfill ? { WebSocketPolyfill: opts.WebSocketPolyfill } : {}),
    });
    // One editor, one presence: the provider's document goes by the shown one's id. (Yjs would
    // give it a new one when edits made here come back from the server.)
    Object.defineProperty(this.remote, 'clientID', { get: () => this.doc.clientID, set: () => {} });
    this.provider = new PageProvider({
      websocketProvider: this.socket,
      name: roomName(opts.workspaceId, opts.documentId),
      document: this.remote,
      token: () => this.token(),
      onOpen: () => {
        this.refusalCounted = false;
        // A new socket handshakes by itself: a retry meant for the old one must not follow it.
        this.cancelHandshakeRetry();
      },
      onAuthenticated: ({ scope }) => {
        this.authFailures = 0;
        this.setReadOnly(scope === 'readonly');
        // Progress: the sync step gets a full handshake deadline of its own (CONNECT_TIMEOUT_MS).
        this.connectingSince = undefined;
        this.update();
      },
      onAuthenticationFailed: ({ reason }) => this.onRefused(reason),
      onSynced: ({ state }) => {
        if (!state) return;
        this.handshakeFailures = 0;
        this.connected = true;
        this.everConnected = true;
        this.loaded = true;
        this.resync = false; // the server is about to ask
        this.settle(false);
        this.submissions.synced();
        this.update();
      },
      onStatus: ({ status }) => {
        if (status !== 'connected') {
          this.connected = false;
          this.submissions.lost();
          this.update();
          this.tabs?.look(); // the server's changes now come through the other tabs, if any
        }
      },
      onClose: ({ event }) => {
        this.connected = false;
        this.submissions.lost();
        if (event.reason) this.onRefused(event.reason);
        // The socket itself dropped (the provider marks it disconnected before telling us; a page
        // the server closes on a socket that stays open leaves it connected): its reconnect
        // handshakes anew, so a pending retry would only repeat it, and blind the deadline.
        if (this.socket.status !== 'connected') this.cancelHandshakeRetry();
        // The provider reconnects one second after a drop. Every client of an instance that dies
        // drops at the same moment: each waits a random extra delay, longer after failed
        // handshakes, so they don't all arrive at once (and again together) (Phase 5 M6). (A
        // socket that never got a message is retried by the provider's own connect loop instead,
        // with its jittered exponential backoff: initialDelay applies to the next connect().)
        this.socket.setConfiguration({
          initialDelay: reconnectDelayMs(this.handshakeFailures, this.random),
        });
        this.update();
      },
      onStateless: ({ payload }) => this.onStateless(payload),
      onMessage: ({ message }) => {
        // The server's verdict on something we sent. "Not applied" has one meaning: the
        // connection is view only and what we sent isn't in the page, so it was dropped.
        message.readVarString(); // the page's name
        const type = message.readVarUint();
        this.provider.serverAsked(
          type === MessageType.Sync && message.readVarUint() === 0
            ? message.readVarUint8Array()
            : undefined,
        );
        if (type !== MessageType.SyncStatus) return;
        const applied = message.readVarUint() !== 0;
        if (this.relaying) this.settle(true); // the first answer is about that
        if (!applied) this.onWriteDropped();
      },
    });
    this.provider.onReply = (stateVector, reply) => void this.reply(stateVector, reply);
    this.bindDocuments();
    this.provider.setAwarenessField('user', { id: opts.userId, color: opts.color });
    // Defence in depth behind the server's filter: a peer cursor the editor can't decode would
    // break its cursor plugin and, with it, remote changes (see @syncspace/shared presence.ts).
    // Registered before the editor's own listener, so it sees the state already cleaned.
    const awareness = this.provider.awareness;
    if (awareness) {
      const clean = ({ added, updated }: { added: number[]; updated: number[] }) => {
        for (const id of [...added, ...updated]) {
          const state = awareness.getStates().get(id);
          if (state && 'cursor' in state && !isCaretCursor(state.cursor)) state.cursor = null;
        }
      };
      awareness.on('change', clean);
      this.cleanups.push(() => awareness.off('change', clean));
    }
    // Before the editor binds: a page stored before M8 may hold top-level content the editor
    // can't show, and would otherwise fail to open for everyone.
    this.cleanups.push(
      guardRootContent(this.doc.getXmlFragment(DOCUMENT_FRAGMENT), () =>
        this.readOnly ? this.provider : ROOT_CLEANUP,
      ),
    );
    this.tracker = new AckTracker(
      this.doc,
      this.provider,
      () => this.update(),
      Date.now,
      [LOCAL_RESTORE_ORIGIN],
      this.id,
    );
    this.tracker.onSaved = (updates) => this.toRemote(updates);
    this.submissions = new Submissions({
      tracker: this.tracker,
      own: this.id,
      ready: () =>
        this.connected &&
        !this.settling &&
        !this.resync &&
        !this.stopped &&
        !this.destroyed &&
        !this.unverified,
      claim: (by, onGranted) => claimEdits(opts.userId, opts.documentId, by, onGranted),
      canClaim,
      remote: this.remote,
      complete: () => this.later.length === 0,
      // What they were typed on is gone, so it was refused: they are kept for their owner.
      onOrphans: (updates) => void this.startOver('unverified', updates),
      check: (update) => this.checkRefused(update),
      onHeld: (check) => {
        if (check === 'unknown') this.holdBack();
        else void this.onRefusedElsewhere(check);
      },
      send: (update) => this.provider.submit(update),
    });
    const localError = (e: LocalStoreError, operation: string) => {
      // Kind and operation only: never content or ids.
      console.warn(`local copy: ${operation} failed (${e.kind})`);
    };
    const localStore = opts.withoutLocalCopy
      ? null
      : opts.localStore !== undefined
        ? opts.localStore
        : localData.available
          ? localData.storeFor(opts.userId, { create: true })
          : null;
    this.persistence = localStore
      ? new DocPersistence(this.doc, {
          docId: opts.documentId,
          workspaceId: opts.workspaceId,
          userId: opts.userId,
          title: opts.title ?? null,
          store: localStore,
          ...(opts.localStore === undefined
            ? { reopen: () => localData.storeFor(opts.userId, { create: false }) }
            : {}),
          remoteOrigin: this.provider,
          onChange: () => this.update(),
          onStored: () => this.tabs?.announce(),
          sending: () => this.connected,
          by: this.id,
          pending: () => this.tracker.ownUpdate(),
          owed: () => this.tracker.edits.filter((e) => !e.taken),
          onRefused: (reason) => this.stopRefused(reason),
          onError: localError,
        })
      : null;
    this.tabs = localStore
      ? new TabSync({
          userId: opts.userId,
          docId: opts.documentId,
          doc: this.doc,
          store: localStore,
          startedAt: this.startedAt,
          connected: () => this.connected,
          // Not on its way out, and only once the server has said this page may be edited here.
          mayTake: () => !this.released && !this.unverified && this.loaded && !this.readOnly,
          pending: () => this.tracker.pendingUpdate(),
          onTaken: (update, by) => {
            this.mayOwe = true;
            this.tracker.takeOver(update, by);
          },
          onSaved: (update) => this.toRemote([update]),
          onAck: (ack) => this.acknowledged(ack),
          onRefused: (reason) => void this.onRefusedElsewhere(reason),
          onError: localError,
        })
      : null;
    this.snapshot = this.compute();
    live.add(this);
    // A provider given its own socket doesn't attach by itself. With a local copy, attach once it
    // is applied: the sync exchange then sends the server only what it lacks.
    if (this.persistence) void this.restoreThenAttach(this.persistence);
    else {
      if (!opts.withoutLocalCopy) this.applyHeld();
      this.provider.attach();
    }

    if (typeof window !== 'undefined') {
      const goOnline = () => {
        this.online = true;
        this.update();
        if (this.unverified) return void this.recheck();
        // Don't wait for the backoff when the network is back; only for a random part of the
        // spread, as every page of the office may come back at the same moment (M6).
        if (!this.stopped && this.socket.status === 'disconnected') {
          this.socket.setConfiguration({ initialDelay: reconnectDelayMs(0, this.random) });
          void this.socket.connect();
        }
      };
      const goOffline = () => {
        this.online = false;
        this.update();
      };
      window.addEventListener('online', goOnline);
      window.addEventListener('offline', goOffline);
      // Re-evaluate "stalled" while changes wait.
      const tick = window.setInterval(() => {
        this.watchConnecting();
        this.update();
      }, 1000);
      // Closing the tab with unconfirmed changes loses them: let the browser ask first.
      // With every waiting change stored on this device, they come back with the page (M2).
      const beforeUnload = (e: BeforeUnloadEvent) => {
        if (this.holdsSaveableChanges() && this.snapshot.local !== 'stored') {
          e.preventDefault();
          e.returnValue = '';
        }
      };
      window.addEventListener('beforeunload', beforeUnload);
      this.cleanups.push(() => {
        window.removeEventListener('online', goOnline);
        window.removeEventListener('offline', goOffline);
        window.removeEventListener('beforeunload', beforeUnload);
        window.clearInterval(tick);
      });
    }
    this.cleanups.push(
      onAuthBroadcast((m) => {
        if (m.type === 'logout') this.stop({ signedOut: true });
      }),
      onAccessTokenChange((t) => {
        if (!t || !this.isMine(t.userId)) this.stop({ signedOut: true });
      }),
    );
  }

  isFor(documentId: string): boolean {
    return this.who.documentId === documentId;
  }

  private isMine(userId: string | null | undefined): boolean {
    return userId == null || userId === this.who.userId;
  }

  /** Edits of this page that outlived this user's previous session only in this tab's memory. */
  private applyHeld(): void {
    const { userId, documentId } = this.who;
    const entry = heldEdits.peek(userId, documentId);
    const update = heldEdits.take(userId, documentId);
    if (!update) return;
    this.inherited = entry;
    for (const part of entry?.parts ?? []) {
      Y.applyUpdate(this.doc, part.update, new HeldOrigin(part.by));
      this.tracker.addPending([part.update], part.by); // also when the device had them stored
    }
    this.mayOwe = true;
  }

  private async restoreThenAttach(persistence: DocPersistence): Promise<void> {
    let attached = false;
    const attach = () => {
      if (attached || this.destroyed) return;
      attached = true;
      // Before attaching, also when the copy took too long: then they are checked with the rest
      // before anything is sent. Applied later, they would be sent at once.
      if (!this.stopped) this.applyHeld();
      // If the socket opened meanwhile, attaching hands the provider its open event itself.
      this.provider.attach();
    };
    const timer = setTimeout(attach, LOCAL_RESTORE_TIMEOUT_MS);
    try {
      const r = await persistence.restore(() => !attached && !this.destroyed);
      if (!this.destroyed) {
        this.restored = r.restored;
        this.toRemote(r.known ?? []);
        for (const e of r.owed ?? []) this.tracker.addPending([e.update], e.by);
        if (r.unacknowledged.length > 0) this.mayOwe = true;
      }
    } finally {
      clearTimeout(timer);
      attach();
      this.update();
      this.tabs?.start();
    }
  }

  // ---- for React ---------------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): CollabSnapshot => this.snapshot;

  /** Unconfirmed changes that may still be saved if this session keeps going. */
  holdsSaveableChanges(): boolean {
    return !this.superseded && this.snapshot.pending > 0 && canStillSave(this.snapshot.status);
  }

  /**
   * The page turned view only with edits on their way: the server's answer to each says whether
   * it took them. Until then they are neither saved nor refused.
   */
  private awaitsVerdict(): boolean {
    return (
      !this.stopped &&
      this.connected &&
      this.readOnly &&
      this.mayOwe &&
      this.snapshot.pending > 0 &&
      this.snapshot.status === 'cannot-save'
    );
  }

  /**
   * The page is going away (in-app navigation). With changes still on their way, the connection
   * stays up in the background, without presence, until the server confirms them, they become
   * unsaveable, or the tab closes (the leave-page warning and the sign-out guard still apply).
   * Otherwise it is destroyed at once. Destroying it with changes pending would drop them
   * silently: client-side navigation fires no `beforeunload`.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    const needed = () => this.holdsSaveableChanges() || this.awaitsVerdict();
    if (!needed()) return this.destroy();
    this.provider.awareness?.setLocalState(null);
    this.subscribe(() => {
      if (!needed()) queueMicrotask(() => this.destroy());
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    live.delete(this);
    clearTimeout(this.reauthTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.recheckTimer);
    clearTimeout(this.settleTimer);
    this.submissions.end();
    for (const c of this.cleanups) c();
    this.persistence?.destroy();
    this.tabs?.stop();
    this.tracker.destroy();
    this.provider.destroy();
    this.socket.destroy();
    this.doc.destroy();
    this.remote.destroy();
    this.listeners.clear();
  }

  // ---- internals ---------------------------------------------------------------------------------

  /** What the server sends shows at once; what the page is given as the server's is known as such. */
  private bindDocuments(): void {
    let mirroring = false;
    let adding = false;
    const mirror = (to: Y.Doc) => (update: Uint8Array, origin: unknown) => {
      if (origin !== this.provider || mirroring) return;
      mirroring = true;
      try {
        Y.applyUpdate(to, update, this.provider);
      } finally {
        mirroring = false;
      }
    };
    this.remote.on('update', mirror(this.doc));
    this.doc.on('update', mirror(this.remote));
    this.remote.on('afterAllTransactions', () => {
      if (this.later.length > 0) this.toRemote([]); // what they build on may have come
      const { pendingStructs, pendingDs } = this.remote.store;
      if ((!pendingStructs && !pendingDs) || adding) return;
      // Someone built on what this tab just sent: so the server took it.
      const sent = this.submissions.inFlight.map((e) => e.update);
      const has = contains(this.remote);
      const missing = sent.filter((u) => !has(u));
      if (missing.length === 0) return;
      adding = true;
      try {
        this.toRemote(missing);
      } finally {
        adding = false;
      }
    });
  }

  /** These are the server's: they are in its page, or it confirmed them. */
  private toRemote(updates: readonly Uint8Array[]): void {
    const waiting = [...new Set([...this.later, ...updates])];
    // All that can stand together: stored rows are merged, so two of them may need each other.
    let group = waiting;
    for (let before = -1; before !== group.length;) {
      before = group.length;
      const there = union(group.map((u) => editsOf(u)));
      group = group.filter((u) => standsOn(this.remote, u, there));
    }
    // Read from this device, and only now known to belong: the server may have lost it.
    const has = contains(this.remote);
    if (group.some((u) => this.later.includes(u) && !has(u))) this.resync = true;
    this.later = waiting.filter((u) => !group.includes(u));
    if (group.length === 0) return;
    // As a local transaction of the provider's: not sent, and not taken for another client's.
    const all = Y.mergeUpdates(group);
    Y.transact(this.remote, () => Y.applyUpdate(this.remote, all), this.provider);
  }

  /** Has the server ask again what it lacks, once nothing else is on its way to it. */
  private syncAgain(): void {
    if (!this.resync || !this.connected || this.settling || this.stopped) return;
    if (this.submissions.inFlight.length > 0) return;
    this.resync = false;
    this.settle(false);
    this.provider.forceSync();
  }

  private acknowledged(ack: string): void {
    this.lastAck = ack;
    this.tracker.acknowledge(ack);
  }

  /** `done`: the server has answered what it was sent after the handshake, or needed nothing. */
  private settle(done: boolean): void {
    clearTimeout(this.settleTimer);
    this.settling = !done;
    this.relaying = false;
    if (done) {
      this.syncAgain();
      this.submissions.poke();
    }
    // It always asks; if it ever doesn't, edits must not wait for good.
    else this.settleTimer = setTimeout(() => !this.relaying && this.settle(true), SETTLE_MS);
  }

  /**
   * The server asked what it lacks: at most what it had taken before and lost since, as nothing
   * else is in `remote`. Edits refused since are not sent back to it, wherever they came from.
   */
  private async reply(stateVector: Uint8Array, reply: () => void): Promise<void> {
    const turn = this.handshake;
    this.settling = this.relaying = true;
    const lacks = Y.encodeStateAsUpdate(this.remote, stateVector);
    const ack = this.lastAck ? decodeAck(this.lastAck) : null;
    const check =
      this.remote.store.pendingStructs || this.remote.store.pendingDs
        ? 'unknown'
        : await this.checkRefused(lacks, ack);
    if (this.stopped || this.destroyed || turn !== this.handshake) return;
    if (check === null) return reply();
    if (check === 'unknown') {
      // Edits here may build on what isn't sent back: they wait until that can be checked.
      if (Object.keys(editsOf(lacks).inserts).length === 0) return this.settle(true);
      this.settleTimer = setTimeout(() => {
        this.settling = this.relaying = false;
        this.resync = true;
        this.syncAgain();
      }, RECHECK_MS);
      return;
    }
    void this.startOver(check, []); // the page is read from the server again
  }

  /** Drops a connection whose handshake has hung (see CONNECT_TIMEOUT_MS); runs every second. */
  watchConnecting(now = Date.now()): void {
    // Read the socket itself: its first attempt starts before the provider relays statuses.
    if (
      this.stopped ||
      this.connected ||
      this.socket.status === 'disconnected' ||
      this.retryTimer !== undefined // waiting on purpose before trying again
    ) {
      this.connectingSince = undefined;
      return;
    }
    this.connectingSince ??= now;
    if (now - this.connectingSince < CONNECT_TIMEOUT_MS) return;
    this.connectingSince = undefined;
    // The next connect() waits longer (onClose sets its initial delay); the provider's own connect
    // loop, if this socket never opened, keeps its own backoff.
    this.handshakeFailures++;
    // The provider's own way to give up on a dead socket (its checkConnection): a forced close
    // event, which every close listener sees (the provider's included) and after which it retries
    // with backoff as for any other drop. `emit` is protected in its typings only.
    (this.socket as unknown as { emit(event: string, payload: unknown): void }).emit('close', {
      event: { code: 4408, reason: 'forced' },
    });
  }

  private async token(): Promise<string> {
    if (this.forceRefresh || isExpiring(getAccessToken(), TOKEN_LEAD_MS)) {
      this.forceRefresh = false;
      try {
        const refreshed = await refreshSession();
        if (refreshed === null) this.stop({ signedOut: true });
      } catch {
        // Network trouble: try with what we have; a refusal brings us back here.
      }
    }
    // Not even an empty answer: the provider would go on with the handshake, and queue it on a
    // closed socket for the next one. This handshake ends here.
    if (!(await this.maySend())) return new Promise<string>(() => {});
    const t = getAccessToken();
    if (t && !this.isMine(t.userId)) this.stop({ signedOut: true });
    return t && !this.stopped ? t.token : '';
  }

  /**
   * Before any handshake (which sends what the server lacks): edits this session holds may have
   * been refused meanwhile through another tab, or earlier. Access may even be back since; they
   * still aren't sent. Nor are they when that can't be read. False: this handshake must not go on.
   * (After a stop it may: it then carries no token.)
   */
  private async maySend(): Promise<boolean> {
    const turn = ++this.handshake;
    for (const wait of [...REFUSAL_RETRY_MS, null]) {
      const check = await this.checkRefused();
      if (!this.stopped && turn !== this.handshake) return false; // a newer one goes on
      if (this.stopped || check === null) return true;
      if (check !== 'unknown' && (await this.onRefusedElsewhere(check))) return true;
      if (!this.stopped && turn !== this.handshake) return false;
      if (wait === null) break;
      await new Promise((r) => setTimeout(r, wait));
      if (this.destroyed || turn !== this.handshake) return false;
    }
    if (!this.destroyed && turn === this.handshake) this.holdBack();
    return false;
  }

  private async checkRefused(
    pending: Uint8Array | null = this.tracker.pendingUpdate(),
    ack?: Y.Snapshot | null,
  ): Promise<RefusalCheck> {
    if (!pending || this.stopped) return null;
    const { userId, documentId } = this.who;
    try {
      return (
        tabSetAside.refusedBefore(userId, documentId, pending, this.startedAt, ack) ??
        (await this.persistence?.refusedBefore(pending, this.startedAt, this.onlyHere(), ack)) ??
        null
      );
    } catch {
      return 'unknown';
    }
  }

  /** No other tab can have had the unsaved edits here, unless this session stored them. */
  private onlyHere(): boolean {
    return this.inherited?.onlyHere ?? true;
  }

  /**
   * Edits this session holds were refused through another tab. Its own: it stops, and they are
   * set aside. Only ones it took over: it starts over without them (see `startOver`). False: which
   * of the two can't be read.
   */
  private async onRefusedElsewhere(reason: RefusalReason): Promise<boolean> {
    if (this.tracker.takenOver.length > 0) {
      const own = await this.checkRefused(this.tracker.ownUpdate());
      if (own === 'unknown') return false;
      if (own === null) {
        await this.startOver(reason);
        return true;
      }
    }
    this.stopRefused(reason);
    return true;
  }

  /**
   * The document here holds refused edits of another tab, and can't let go of them. This session
   * ends without sending anything; what was typed here is in the store, and the page goes on in a
   * new session, which reads it from there (`superseded`). If that isn't certain, it is all set
   * aside instead.
   */
  private async startOver(reason: RefusalReason, sent?: readonly Uint8Array[]): Promise<void> {
    if (this.stopped || this.destroyed) return;
    this.stopped = this.startingOver = true;
    let recorded: (ok: boolean) => void = () => {};
    this.submissions.end(new Promise((resolve) => (recorded = resolve)));
    this.tabs?.stop();
    this.unverified = undefined;
    clearTimeout(this.recheckTimer);
    clearTimeout(this.reauthTimer);
    this.cancelHandshakeRetry();
    this.connected = false;
    this.socket.disconnect();
    this.update();
    const { userId, documentId } = this.who;
    const refused: Uint8Array[] = [...(sent ?? [])];
    for (const u of sent ? [] : this.tracker.takenOver) {
      const check =
        tabSetAside.refusedBefore(userId, documentId, u, this.startedAt) ??
        (await this.persistence?.refusedBefore(u, this.startedAt, false));
      if (check) refused.push(u);
    }
    const safe =
      refused.length > 0
        ? (await this.persistence?.letGo(reason, Y.mergeUpdates(refused))) === true
        : sent !== undefined && (await this.persistence?.finalFlush()) === true;
    // Typed while that was being done: not in the store, so it is kept with the rest.
    if (safe && !this.persistence?.unstored) {
      this.superseded = true;
      recorded(true);
      announceSetAside();
    } else {
      if (reason === 'too-large') this.tooLarge = true;
      else if (reason === 'invalid-content') this.invalidContent = true;
      else this.viewOnly = true;
      void this.putAway(reason, this.tracker.pendingUpdate()).then(recorded);
    }
    if (!this.destroyed) this.update();
  }

  private stopRefused(reason: RefusalReason): void {
    if (this.stopped || this.destroyed) return;
    if (reason === 'too-large') this.stop({ tooLarge: true });
    else if (reason === 'invalid-content') this.stop({ invalidContent: true });
    // Access may be back: the page itself is for the server to judge, in a new session.
    else this.stop({ viewOnly: true, reason });
  }

  /** Nothing connects, so nothing is sent, until the edits here have been checked. */
  private holdBack(): void {
    const pending = this.tracker.pendingUpdate();
    if (!pending || this.stopped) return;
    try {
      this.unverified = recover(this.doc, pending);
    } catch {
      this.unverified = { blocks: [], removed: false, exact: false };
    }
    clearTimeout(this.reauthTimer);
    this.cancelHandshakeRetry();
    this.connected = false;
    this.socket.disconnect();
    this.scheduleRecheck(RECHECK_MS);
    this.update();
  }

  private scheduleRecheck(ms: number): void {
    clearTimeout(this.recheckTimer);
    this.recheckTimer = setTimeout(() => void this.recheck(), ms);
  }

  /** Reads again whether the edits held back were refused: connects, sets them aside, or waits. */
  async recheck(): Promise<void> {
    if (!this.unverified || this.rechecking) return;
    this.rechecking = true;
    const check = await this.checkRefused();
    this.rechecking = false;
    if (!this.unverified || this.stopped || this.destroyed) return;
    if (check === 'unknown') return this.scheduleRecheck(RECHECK_MS);
    if (check !== null) {
      if (!(await this.onRefusedElsewhere(check))) this.scheduleRecheck(RECHECK_MS);
      return;
    }
    // The old socket must be gone first: connect() does nothing while it still counts as open.
    if (this.socket.status !== 'disconnected') return this.scheduleRecheck(250);
    clearTimeout(this.recheckTimer);
    this.unverified = undefined;
    this.update();
    void this.socket.connect(); // its handshake checks once more
  }

  /** Their owner would rather go on without the edits held back: set aside, never sent. */
  setAsideUnverified(): void {
    if (this.unverified) this.stopRefused('unverified');
  }

  private setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
    if (!readOnly) this.mayOwe = true;
  }

  private onWriteDropped(): void {
    if (this.stopped || !this.readOnly || !this.mayOwe || this.tracker.count === 0) return;
    this.stop({ viewOnly: true });
  }

  private onRefused(reason: string): void {
    if ((TERMINAL_CLOSE_REASONS as readonly string[]).includes(reason)) {
      this.stop({ closed: reason as TerminalCloseReason });
    } else if (reason === 'unauthenticated' || reason === 'token-expired') {
      this.forceRefresh = true;
      if (!this.refusalCounted) {
        this.refusalCounted = true;
        this.authFailures++;
        if (this.authFailures > MAX_AUTH_FAILURES) this.stop({ signedOut: true });
        else this.scheduleReauthentication();
      }
    } else if (reason === 'too-large' || reason === 'invalid-content') {
      if (this.startingOver) return; // the same refusal, told again
      // Only another tab's edits were sent (or none, and there are no others): those are refused,
      // and what was made here goes on without them.
      const { inFlight } = this.submissions;
      const about = inFlight.length > 0 ? inFlight : this.tracker.edits;
      if (!this.stopped && !this.relaying && about.length > 0 && about.every((e) => e.taken))
        void this.startOver(
          reason,
          about.map((e) => e.update),
        );
      else this.stop(reason === 'too-large' ? { tooLarge: true } : { invalidContent: true });
    } else if (reason === 'unavailable') {
      if (!this.refusalCounted) {
        this.refusalCounted = true;
        this.handshakeFailures++;
        this.scheduleHandshakeRetry();
      }
    }
    // Socket-level closes: the provider reconnects (see onClose for the delay).
    this.update();
  }

  private onStateless(payload: string): void {
    let message: { type?: unknown; snapshot?: unknown; readOnly?: unknown };
    try {
      message = JSON.parse(payload) as typeof message;
    } catch {
      return;
    }
    if (message.type === 'persisted' && typeof message.snapshot === 'string') {
      this.acknowledged(message.snapshot);
      this.persistence?.acknowledge(message.snapshot);
    } else if (message.type === 'access' && typeof message.readOnly === 'boolean') {
      this.setReadOnly(message.readOnly);
      this.update();
    }
  }

  /**
   * The server ends one page's connection with a message on the shared socket (or refuses its
   * handshake), and the socket itself stays open: nothing would reconnect, so the page would wait
   * forever. Authenticate again on the same socket instead (a fresh token, then the sync step);
   * `token()` refreshes first, and a
   * session that can no longer be refreshed (signed out elsewhere, password changed) stops as
   * signed out. A dropped socket needs nothing here: its reconnect sends the token anyway.
   */
  private scheduleReauthentication(): void {
    clearTimeout(this.reauthTimer);
    this.reauthTimer = setTimeout(() => {
      this.reauthTimer = undefined;
      if (this.stopped || this.destroyed || this.socket.status !== 'connected') return;
      this.refusalCounted = false; // a new attempt: its refusal counts again
      // Token and sync (M6 review): the server's close dropped the document and what we had sent
      // for it, and only a sync step makes it send the document again. A no-op once authenticated.
      void this.provider.authenticate();
    }, REAUTH_DELAY_MS * this.authFailures);
  }

  /**
   * The server couldn't decide (the backend is down or slow, or the server is overloaded) and said
   * `unavailable`. It refuses one page with a message and keeps the shared socket open, so nothing
   * would reconnect: before M6 the page waited for the handshake deadline, then reconnected one
   * second later, every ~16 s in step with every other page refused at the same time. Now the
   * handshake (token and sync) is tried again on the same socket after a random delay that doubles
   * with each refusal in a row ({@link reconnectDelayMs}); a dropped socket needs nothing here (its
   * reconnect handshakes anyway, after its own delay), and its pending retry is cancelled.
   */
  private scheduleHandshakeRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = undefined;
        if (this.stopped || this.destroyed || this.socket.status !== 'connected') return;
        this.refusalCounted = false; // a new attempt: its refusal counts again
        void this.provider.authenticate(); // token and sync, as in scheduleReauthentication
      },
      reconnectDelayMs(this.handshakeFailures, this.random),
    );
  }

  private cancelHandshakeRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private stop(why: {
    closed?: TerminalCloseReason;
    signedOut?: boolean;
    tooLarge?: boolean;
    invalidContent?: boolean;
    viewOnly?: boolean;
    /** Why, when it isn't what the flag says. */
    reason?: RefusalReason;
  }) {
    if (why.closed) this.closed = why.closed;
    if (why.signedOut && !this.stopped) this.keepUnconfirmed();
    if (why.signedOut) this.signedOut = true;
    if (why.tooLarge) this.tooLarge = true;
    if (why.invalidContent) this.invalidContent = true;
    if (why.viewOnly) this.viewOnly = true;
    this.stopped = true;
    this.tabs?.stop();
    this.unverified = undefined;
    clearTimeout(this.recheckTimer);
    // This device's copy: gone with the access, or because the server will never take its
    // changes (6.6), which are set aside; kept as it is when only the session ended.
    const refusal =
      why.closed ??
      (why.tooLarge
        ? 'too-large'
        : why.invalidContent
          ? 'invalid-content'
          : why.viewOnly
            ? (why.reason ?? 'read-only')
            : undefined);
    this.submissions.end(refusal && this.putAway(refusal));
    clearTimeout(this.reauthTimer);
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.connected = false;
    this.socket.disconnect();
    this.update();
  }

  /**
   * Which edits here a refusal is about. Without access, all of them. Over their content, all that
   * was sent, and what was made here (M4). What other sessions made and wasn't sent stays with the
   * page's copy: the server never saw it with these. Nothing sent and nothing made here: then it
   * can't be told, so all of them.
   */
  private refusedFor(reason: RefusalReason): Edit[] {
    const { edits } = this.tracker;
    if (reason !== 'too-large' && reason !== 'invalid-content') return [...edits];
    if (this.relaying) return [...edits]; // about the page itself: see `putAway`
    const about = edits.filter((e) => e.sent || e.by === this.id);
    return about.length > 0 ? about : [...edits];
  }

  /** Ends this page's copy on this device; the user's own unsaved edits are kept for them. */
  private putAway(
    reason: RefusalReason,
    pending = merge(this.refusedFor(reason)),
  ): Promise<boolean> {
    if (this.refused) return Promise.resolve(false); // set aside already
    const { userId, workspaceId, documentId, title } = this.who;
    let content: RecoveredContent = { blocks: [], removed: false, exact: false };
    if (pending) {
      try {
        content = recover(this.doc, pending);
      } catch {
        // Nothing readable in it: what was refused is still kept.
      }
      this.refused = { reason, content, kept: 'saving' };
    }
    // Without access; or it was the page's own text, from this device, that the server refused to
    // take back: then nothing of the copy may be sent again either.
    const lost =
      (TERMINAL_CLOSE_REASONS as readonly string[]).includes(reason) ||
      (this.relaying && (reason === 'too-large' || reason === 'invalid-content'));
    const kept = !this.persistence
      ? Promise.resolve<Kept>(pending ? 'failed' : 'none')
      : lost
        ? this.persistence.forget(reason, pending)
        : this.persistence.setAside(reason, pending);
    const settle = (outcome: Kept) => {
      if (outcome === 'failed' && pending)
        tabSetAside.add(
          userId,
          { pageId: documentId, workspaceId, title, reason, at: Date.now(), content },
          pending,
        );
      if (this.refused)
        this.refused = { ...this.refused, kept: outcome === 'failed' ? 'tab' : 'device' };
      announceSetAside();
      if (!this.destroyed) this.update();
    };
    if (!this.persistence) {
      settle(pending ? 'failed' : 'none');
      return Promise.resolve(true); // nothing is stored, so no other tab has them
    }
    return kept.then((outcome) => {
      settle(outcome);
      return outcome !== 'failed';
    });
  }

  /**
   * The session is over with changes the server hasn't confirmed: they stay in memory, for this
   * user only, until this device has them stored. (The store may already be closing: its last
   * write was started then, and its outcome is awaited here.)
   */
  private keepUnconfirmed(): void {
    // What was taken over from another tab came from the store.
    const parts = this.tracker.edits.filter((e) => !e.taken);
    const update = merge(parts);
    if (!update) return;
    const { userId, workspaceId, documentId } = this.who;
    const entry = heldEdits.hold(
      userId,
      workspaceId,
      documentId,
      update,
      parts.map(({ by, update: u }) => ({ by, update: u })),
    );
    void this.persistence?.finalFlush().then((stored) => {
      if (stored && this.persistence?.mode !== 'off') heldEdits.release(userId, entry);
      else if (this.onlyHere() && this.persistence?.neverStored(update))
        heldEdits.neverStored(entry);
    });
  }

  private compute(): CollabSnapshot {
    const pending = this.tracker?.count ?? 0;
    const status = deriveStatus({
      online: this.online,
      connected: this.connected,
      everConnected: this.everConnected,
      pending,
      stalled: this.connected && (this.tracker?.waitingMs() ?? 0) > STALL_MS,
      closed: this.closed,
      signedOut: this.signedOut,
      tooLarge: this.tooLarge,
      invalidContent: this.invalidContent,
      unverified: this.unverified !== undefined,
      readOnly: this.viewOnly || (this.loaded && this.readOnly),
    });
    const local = this.persistence
      ? deriveLocal({ mode: this.persistence.mode, unstored: this.persistence.unstored }, pending)
      : 'off';
    return {
      status,
      pending,
      local,
      localError: local === 'failed' ? (this.persistence?.errorKind ?? null) : null,
      restored: this.restored,
      refused: this.refused,
      unverified: this.unverified,
      superseded: this.superseded,
      // Nothing to write to until the content is here, nor after the server let us go.
      readOnly: this.readOnly || !this.loaded || this.stopped || this.unverified !== undefined,
      loaded: this.loaded,
      closed: this.closed,
      why:
        status !== 'cannot-save'
          ? undefined
          : this.tooLarge
            ? 'too-large'
            : this.invalidContent
              ? 'invalid-content'
              : this.refused?.reason === 'unverified'
                ? 'unverified'
                : 'read-only',
    };
  }

  private update(): void {
    this.syncAgain();
    this.submissions?.poke();
    const next = this.compute();
    const prev = this.snapshot;
    if (
      prev &&
      prev.status === next.status &&
      prev.pending === next.pending &&
      prev.readOnly === next.readOnly &&
      prev.loaded === next.loaded &&
      prev.closed === next.closed &&
      prev.local === next.local &&
      prev.localError === next.localError &&
      prev.restored === next.restored &&
      prev.refused === next.refused &&
      prev.unverified === next.unverified &&
      prev.superseded === next.superseded
    )
      return;
    this.snapshot = next;
    for (const l of this.listeners) l();
  }
}
