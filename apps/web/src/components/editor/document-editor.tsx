'use client';

import { Extension } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import { Placeholder } from '@tiptap/extensions';
import { EditorContent, useEditor } from '@tiptap/react';
import { Eye, Lock, MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { useOptionalAttachments } from '@/components/attachments/attachments-context';
import { RecoveredEdits, REFUSAL_TEXT } from '@/components/recovery/recovered-edits';
import { openSetAsidePanel } from '@/components/recovery/set-aside-panel';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import type { DocumentAccess, WorkspaceDetail } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { ACCEPT_ATTRIBUTE } from '@/lib/attachments/files';
import { CollabSession, type CollabSnapshot } from '@/lib/collab/session';
import { useMembers } from '@/lib/workspaces/hooks';
import { editorDocumentExtensions, insertUploaded, rememberPosition } from './attachment-nodes';
import { LinkDialog } from './link-dialog';
import { colorFor, PresenceBar, useCollaborators } from './presence';
import { SaveIndicator } from './save-indicator';
import { SelectionToolbar } from './selection-toolbar';
import { SlashMenu, slashKeys } from './slash-menu';
import { EditorToolbar } from './toolbar';

export interface DocumentEditorProps {
  ws: WorkspaceDetail;
  documentId: string;
  /** The access the API reported (for wording only: the collab server decides what is written). */
  access: DocumentAccess;
  /** The page's title, kept with this device's copy (Phase 6 M4). */
  title?: string;
  /** Lets the page react when the server closes the page for us (e.g. refresh the tree). */
  onLostAccess?: () => void;
  /** Tests: a WebSocket implementation and server URL. */
  connection?: { url: string; WebSocketPolyfill?: unknown };
}

/**
 * A page's body: TipTap bound to the page's Yjs document, kept in sync and saved by the
 * collaboration server (M4). There is no other way content is loaded or saved.
 *
 * Whether you can type is the server's answer for this connection (read-only for VIEW and
 * COMMENT, and until the content has loaded), not the toolbar's visibility: the server drops a
 * read-only connection's writes whatever the page does.
 */
export default function DocumentEditor({
  ws,
  documentId,
  access,
  title,
  onLostAccess,
  connection,
}: DocumentEditorProps) {
  const { user } = useAuth();
  const userId = user?.id;
  const [session, setSession] = useState<CollabSession | null>(null);
  // A session whose edits were refused never connects again: the page starts anew in another.
  const [round, setRound] = useState(0);
  const withoutCopy = useRef(false);
  const titleRef = useRef(title);
  titleRef.current = title;

  useEffect(() => {
    if (!userId) return;
    const withoutLocalCopy = withoutCopy.current;
    withoutCopy.current = false;
    const s = new CollabSession({
      workspaceId: ws.id,
      documentId,
      userId,
      color: colorFor(userId),
      ...(titleRef.current ? { title: titleRef.current } : {}),
      ...(withoutLocalCopy ? { withoutLocalCopy } : {}),
      ...(connection?.url ? { url: connection.url } : {}),
      ...(connection?.WebSocketPolyfill ? { WebSocketPolyfill: connection.WebSocketPolyfill } : {}),
    });
    setSession(s);
    return () => {
      // Not destroy(): changes still on their way keep the connection until they are confirmed.
      s.release();
      setSession(null);
    };
    // A new session per page and user; `connection` is fixed for a test.
  }, [ws.id, documentId, userId, round]);

  if (!session || !userId) return <EditorSkeleton />;
  return (
    <BoundEditor
      key={session.doc.guid}
      session={session}
      ws={ws}
      userId={userId}
      access={access}
      onStartAgain={(opts) => {
        withoutCopy.current = opts?.withoutLocalCopy ?? false;
        setRound((n) => n + 1);
      }}
      {...(onLostAccess ? { onLostAccess } : {})}
    />
  );
}

const NO_SNAPSHOT: CollabSnapshot = {
  status: 'connecting',
  pending: 0,
  readOnly: true,
  loaded: false,
  closed: undefined,
  why: undefined,
  local: 'off',
  localError: null,
  restored: false,
  refused: undefined,
  unverified: undefined,
  superseded: false,
};

function BoundEditor({
  session,
  ws,
  userId,
  access,
  onStartAgain,
  onLostAccess,
}: {
  session: CollabSession;
  ws: WorkspaceDetail;
  userId: string;
  access: DocumentAccess;
  onStartAgain: (opts?: { withoutLocalCopy: boolean }) => void;
  onLostAccess?: () => void;
}) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, () => NO_SNAPSHOT);
  // Another tab's edits were refused: the page goes on without them, in a new session.
  const { superseded } = snap;
  const goOn = useRef(onStartAgain);
  goOn.current = onStartAgain;
  useEffect(() => {
    if (superseded) goOn.current();
  }, [superseded]);
  const [linkOpen, setLinkOpen] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const slashHandler = useRef<((e: KeyboardEvent) => boolean) | null>(null);
  const openLink = useRef(() => setLinkOpen(true));
  const attachments = useOptionalAttachments();
  const fileInput = useRef<HTMLInputElement>(null);
  // Set below once the editor exists; read by paste and drop handlers created with it.
  const uploadInto = useRef<(files: File[], pos?: number) => boolean>(() => false);

  const members = useMembers(ws.id, { query: '', role: '', sort: 'NAME' }, 100);
  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of members.data?.pages ?? []) for (const x of p.items) m.set(x.userId, x.fullName);
    return m;
  }, [members.data]);
  const namesRef = useRef(names);
  namesRef.current = names;
  const nameOf = (id: string) => namesRef.current.get(id) ?? 'Someone';

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable: false,
      extensions: [
        ...editorDocumentExtensions(),
        Collaboration.configure({ document: session.doc, field: DOCUMENT_FRAGMENT }),
        CollaborationCaret.configure({
          provider: session.provider,
          user: { id: userId, color: colorFor(userId) },
          // Names come from this app's member list for the id the server stamped, never from
          // the awareness state itself. Built with DOM text nodes: no HTML is interpreted.
          render: (u: Record<string, unknown>) => {
            const id = typeof u.id === 'string' ? u.id : '';
            const color = id ? colorFor(id) : '#6b7280';
            const caret = document.createElement('span');
            caret.className = 'collaboration-carets__caret';
            caret.style.borderColor = color;
            const label = document.createElement('span');
            label.className = 'collaboration-carets__label';
            label.style.backgroundColor = color;
            label.textContent = id ? (namesRef.current.get(id) ?? 'Someone') : 'Someone';
            caret.append(label);
            return caret;
          },
          selectionRender: (u: Record<string, unknown>) => ({
            nodeName: 'span',
            class: 'collaboration-carets__selection',
            style: `background-color: ${typeof u.id === 'string' ? colorFor(u.id) : '#6b7280'}33`,
          }),
        }),
        Placeholder.configure({
          placeholder: ({ editor: e }) =>
            e.isEditable ? "Start writing, or type '/' for blocks…" : 'This page is empty.',
          showOnlyCurrent: true,
        }),
        slashKeys(slashHandler),
        Extension.create({
          name: 'linkShortcut',
          addKeyboardShortcuts: () => ({
            'Mod-k': () => {
              openLink.current();
              return true;
            },
          }),
        }),
      ],
      editorProps: {
        // Files pasted or dropped are uploaded, then inserted where they were put. Clipboard data
        // with text as well (e.g. from a word processor, which adds a picture of the text) is
        // pasted as text.
        handlePaste: (_view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (!files.length || event.clipboardData?.getData('text/plain')) return false;
          return uploadInto.current(files);
        },
        handleDrop: (view, event, _slice, moved) => {
          const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
          if (moved || !files.length) return false;
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          event.preventDefault();
          return uploadInto.current(files, at?.pos);
        },
        attributes: {
          class: 'ss-prose',
          'aria-label': 'Page content',
          role: 'textbox',
          'aria-multiline': 'true',
        },
      },
    },
    [session],
  );

  const editable = !snap.readOnly;
  const canAttach = !!attachments && editable;
  uploadInto.current = (files, pos) => {
    if (!editor || !attachments || !canAttach) return false;
    let at = rememberPosition(editor, pos ?? editor.state.selection.to);
    attachments.uploadFiles(files, (att) => {
      // The next file to finish goes after this one, so a batch keeps a sensible order.
      if (insertUploaded(editor, att, at)) at = rememberPosition(editor, editor.state.selection.to);
    });
    return true;
  };
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setEditable(editable, false);
    editor.view.dom.setAttribute('aria-readonly', String(!editable));
  }, [editor, editable]);

  const closed = snap.closed;
  useEffect(() => {
    if (closed) onLostAccess?.();
  }, [closed, onLostAccess]);

  const people = useCollaborators(session.provider, session.doc.clientID);

  const refused = snap.refused;
  // Edits that could be neither checked nor put away may still be on this device: the page then
  // opens without this device's copy, or it would find them again.
  const startAgain = () =>
    onStartAgain({
      withoutLocalCopy: refused?.reason === 'unverified' && refused.kept === 'tab',
    });
  if (closed) {
    return (
      <>
        <EmptyState
          icon={Lock}
          title={
            closed === 'document-deleted'
              ? 'This page was deleted'
              : "You don't have access to this page anymore"
          }
          className="mt-6"
          action={
            <Link
              href={`/w/${ws.slug}/documents`}
              className={buttonVariants({ variant: 'secondary', size: 'sm' })}
            >
              Back to pages
            </Link>
          }
        >
          {closed === 'document-deleted'
            ? 'Someone deleted it for good.'
            : 'The owner or an admin changed who can open it. Its content is no longer shown or updated here.'}
          {snap.pending > 0 &&
            ` ${snap.pending} change${snap.pending === 1 ? '' : 's'} you made couldn't be saved.`}
        </EmptyState>
        {refused && (
          <div className="mt-4 space-y-2.5">
            <WhereKept kept={refused.kept} />
            <RecoveredEdits content={refused.content} />
          </div>
        )}
      </>
    );
  }

  // The server won't take what was written here. It is shown as what it is, not in the editor,
  // where it would pass for the page.
  if (snap.status === 'cannot-save' && (refused || snap.why !== 'read-only')) {
    return (
      <section aria-label="Edits that couldn't be saved" className="space-y-4">
        <div className="flex min-h-11 items-center justify-end border-b border-border py-1.5">
          <SaveIndicator
            status={snap.status}
            pending={snap.pending}
            why={snap.why}
            kept={refused?.kept}
          />
        </div>
        <div role="alert" className="space-y-1 text-sm">
          <p className="font-medium text-danger">
            {REFUSAL_TEXT[refused?.reason ?? snap.why ?? 'invalid-content']}
          </p>
          {refused && <WhereKept kept={refused.kept} />}
        </div>
        {refused && <RecoveredEdits content={refused.content} />}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={startAgain} disabled={refused?.kept === 'saving'}>
            Open the current page
          </Button>
          {refused && (
            <Button variant="secondary" size="sm" onClick={openSetAsidePanel}>
              All set-aside edits
            </Button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Editor" className="relative">
      <div className="sticky top-0 z-20 -mx-2 mb-4 flex min-h-11 items-center gap-3 border-b border-border bg-background/95 px-2 py-1.5 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        {editor && editable ? (
          <EditorToolbar
            editor={editor}
            onLink={() => setLinkOpen(true)}
            {...(canAttach ? { onAttach: () => fileInput.current?.click() } : {})}
          />
        ) : (
          <div className="flex-1" />
        )}
        <PresenceBar people={people} nameOf={nameOf} meId={userId} />
        <SaveIndicator
          status={snap.status}
          pending={snap.pending}
          closed={snap.closed}
          why={snap.why}
          local={snap.local}
          localError={snap.localError}
        />
      </div>

      {snap.unverified && (
        <div role="alert" className="mb-4 space-y-2.5">
          <p className="text-sm font-medium text-danger">Your unsaved edits haven’t been sent</p>
          <p className="text-sm text-muted-foreground">
            This device can’t read whether they had been refused before. The page stays disconnected
            and read-only until it can, and keeps trying. Copy your text if you need it now.
          </p>
          <RecoveredEdits content={snap.unverified} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void session.recheck()}>
              Try again
            </Button>
            <Button variant="secondary" size="sm" onClick={() => session.setAsideUnverified()}>
              Set these edits aside
            </Button>
          </div>
        </div>
      )}
      {snap.loaded && snap.readOnly && !snap.unverified && snap.status !== 'signed-out' && (
        <ReadOnlyNotice access={access} />
      )}
      {snap.status === 'signed-out' && (
        <p
          role="alert"
          className="mb-4 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          Your session ended
          {snap.pending
            ? snap.local === 'stored'
              ? `, so ${snap.pending} change${snap.pending === 1 ? '' : 's'} couldn't be saved yet. ${snap.pending === 1 ? 'It is' : 'They are'} stored on this device and sent after you sign in again`
              : `, so ${snap.pending} change${snap.pending === 1 ? '' : 's'} couldn't be saved. ${snap.pending === 1 ? 'It exists' : 'They exist'} only in this tab: keep it open`
            : ''}
          .{' '}
          <Link href="/login" className="font-medium underline">
            Sign in again
          </Link>{' '}
          to keep editing.
        </p>
      )}

      <div
        ref={(el) => {
          surface.current = el;
          setContainer(el);
        }}
        className="relative"
      >
        {/* This device's copy shows (read-only) until the server's arrives (Phase 6 M2). */}
        {!snap.loaded && !snap.restored && <EditorSkeleton />}
        <EditorContent
          editor={editor}
          className={snap.loaded || snap.restored ? undefined : 'hidden'}
        />
        {editor && editable && (
          <SlashMenu editor={editor} keyHandler={slashHandler} container={container} />
        )}
        {editor && editable && (
          <SelectionToolbar
            editor={editor}
            container={container}
            onLink={() => setLinkOpen(true)}
          />
        )}
      </div>

      {canAttach && (
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={ACCEPT_ATTRIBUTE}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="editor-file-input"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length) uploadInto.current(files);
          }}
        />
      )}

      {linkOpen && editor && editable && (
        <LinkDialog editor={editor} onClose={() => setLinkOpen(false)} />
      )}
    </section>
  );
}

function WhereKept({ kept }: { kept: 'saving' | 'device' | 'tab' }) {
  return (
    <p className="text-sm text-muted-foreground">
      {kept === 'device'
        ? 'Your edits are set aside on this device. They are not in the page and are never sent again.'
        : kept === 'tab'
          ? 'Your edits exist only in this tab: this device couldn’t store them. Copy them before closing it.'
          : 'Setting your edits aside on this device…'}
    </p>
  );
}

function ReadOnlyNotice({ access }: { access: DocumentAccess }) {
  const comment = access === 'COMMENT';
  const Icon = comment ? MessageSquare : Eye;
  return (
    <p className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      {comment
        ? 'You can comment on this page, so it opens read-only. Commenting arrives in a later release.'
        : access === 'VIEW'
          ? 'You can view this page. Ask its owner for edit access to make changes.'
          : 'This page is read-only for you right now.'}
    </p>
  );
}

function EditorSkeleton() {
  return (
    <div className="space-y-3 py-2" aria-hidden="true">
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-9/12" />
      <Skeleton className="h-4 w-10/12" />
    </div>
  );
}
