'use client';

import { ChevronRight, Plus } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { blockedProps } from '@/components/ui/server-action';
import { useToast } from '@/components/ui/toast';
import type { DocumentSummary, WorkspaceDetail } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { documentErrorMessage } from '@/lib/documents/errors';
import { useServerReady } from '@/lib/net/connectivity';
import { useChildren, useDocument } from '@/lib/documents/hooks';
import { canCreateTopLevel, canEdit, useMovePage, type MoveTarget } from '@/lib/documents/tree';
import { DocIcon, PrivateMark, untitled } from './doc-icon';
import { pageHref, useCreatePage } from './page-dialogs';
import { PageMenu } from './page-menu';

type Zone = 'before' | 'inside' | 'after';

interface TreeState {
  ws: WorkspaceDetail;
  expanded: Set<string>;
  toggle: (id: string, open?: boolean) => void;
  activeId: string | undefined;
  focusId: string | undefined;
  setFocusId: (id: string) => void;
  dragging: DocumentSummary | undefined;
  setDragging: (d: DocumentSummary | undefined) => void;
  move: (doc: DocumentSummary, to: MoveTarget) => void;
}

const TreeContext = createContext<TreeState | null>(null);
const useTree = () => useContext(TreeContext)!;

function activePageId(pathname: string): string | undefined {
  const m = /^\/w\/[^/]+\/d\/([^/]+)/.exec(pathname);
  return m?.[1];
}

/**
 * The workspace's pages in the sidebar: a lazy tree (each level loads when opened) following the
 * WAI-ARIA tree pattern: one tab stop, arrows move (Right opens / goes in, Left closes / goes up),
 * Home/End, Enter opens the page. Pages are moved by dragging (onto a page: inside it; near its top
 * or bottom edge: before or after it) or from the "…" menu (Move to…, Move up/down). Moves show at
 * once and are undone if the server refuses them.
 */
export function PageTree({ ws }: { ws: WorkspaceDetail }) {
  const pathname = usePathname();
  const activeId = activePageId(pathname);
  const active = useDocument(ws.id, activeId);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [focusId, setFocusId] = useState<string>();
  const [dragging, setDragging] = useState<DocumentSummary>();
  const movePage = useMovePage(ws.id);
  const { toast } = useToast();
  const create = useCreatePage(ws);
  const ready = useServerReady();

  // Open the way to the current page.
  const pathKey = active.data?.path.map((p) => p.id).join('/');
  useEffect(() => {
    if (!pathKey) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      pathKey.split('/').forEach((id) => next.add(id));
      return next;
    });
  }, [pathKey]);

  const toggle = useCallback((id: string, open?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const shouldOpen = open ?? !next.has(id);
      if (shouldOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const move = useCallback(
    (doc: DocumentSummary, to: MoveTarget) => {
      if (to.parentId) toggle(to.parentId, true);
      movePage.mutate(
        { doc, ...to },
        {
          onError: (e) =>
            toast({
              tone: 'error',
              title: "Couldn't move the page",
              description: documentErrorMessage(e),
            }),
        },
      );
    },
    [movePage, toast, toggle],
  );

  const state = useMemo<TreeState>(
    () => ({ ws, expanded, toggle, activeId, focusId, setFocusId, dragging, setDragging, move }),
    [ws, expanded, toggle, activeId, focusId, dragging, move],
  );

  return (
    <TreeContext.Provider value={state}>
      <div className="space-y-1">
        <div className="flex items-center justify-between px-2 pb-1">
          <p id="pages-heading" className="text-xs font-medium text-muted-foreground">
            Pages
          </p>
          {canCreateTopLevel(ws.role) && (
            <button
              type="button"
              onClick={() => ready && create.create(null)}
              disabled={create.pending}
              aria-label="New page"
              {...(ready ? {} : blockedProps)}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              <Plus className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <TreeRoot />
      </div>
    </TreeContext.Provider>
  );
}

function TreeRoot() {
  const { ws, dragging, move, focusId, setFocusId } = useTree();
  const root = useChildren(ws.id, null);
  const list = root.data?.pages.flatMap((p) => p.items) ?? [];
  const ref = useRef<HTMLUListElement>(null);

  // One tab stop: the focused item, else the first one.
  useEffect(() => {
    if (!focusId && list[0]) setFocusId(list[0].id);
  }, [focusId, list, setFocusId]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
    const current = (e.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (!current || e.target !== current) return; // keys inside the row's menu button stay there
    const i = items.indexOf(current);
    const focus = (el: HTMLElement | undefined) => {
      if (!el) return;
      e.preventDefault();
      setFocusId(el.dataset.id!);
      el.focus();
    };
    switch (e.key) {
      case 'ArrowDown':
        return focus(items[i + 1]);
      case 'ArrowUp':
        return focus(items[i - 1]);
      case 'Home':
        return focus(items[0]);
      case 'End':
        return focus(items[items.length - 1]);
      default:
    }
  };

  if (root.isPending)
    return <p className="px-2 py-1 text-xs text-muted-foreground">Loading pages…</p>;
  if (root.error)
    return <p className="px-2 py-1 text-xs text-danger">{documentErrorMessage(root.error)}</p>;

  return (
    <ul
      ref={ref}
      role="tree"
      aria-labelledby="pages-heading"
      onKeyDown={onKeyDown}
      className="space-y-px"
      // Dropping on the empty area below the pages: to the end of the top level.
      onDragOver={(e) => dragging && e.target === e.currentTarget && e.preventDefault()}
      onDrop={(e) => {
        if (!dragging || e.target !== e.currentTarget) return;
        e.preventDefault();
        move(dragging, { parentId: null });
      }}
    >
      {list.length === 0 && (
        <li className="px-2 py-1 text-xs text-muted-foreground" role="none">
          No pages yet
        </li>
      )}
      <Level docs={list} level={1} />
      {root.hasNextPage && <LoadMore onClick={() => void root.fetchNextPage()} />}
    </ul>
  );
}

function LoadMore({ onClick }: { onClick: () => void }) {
  return (
    <li role="none">
      <button
        type="button"
        onClick={onClick}
        className="px-2 py-1 text-xs text-primary hover:underline"
      >
        Show more
      </button>
    </li>
  );
}

function Level({ docs, level }: { docs: DocumentSummary[]; level: number }) {
  return (
    <>
      {docs.map((d, i) => (
        <TreeItem key={d.id} doc={d} level={level} prev={docs[i - 1]} next={docs[i + 1]} />
      ))}
    </>
  );
}

function TreeItem({
  doc,
  level,
  prev,
  next,
}: {
  doc: DocumentSummary;
  level: number;
  prev: DocumentSummary | undefined;
  next: DocumentSummary | undefined;
}) {
  const t = useTree();
  const router = useRouter();
  const open = t.expanded.has(doc.id);
  const children = useChildren(t.ws.id, doc.id, open && doc.hasChildren);
  const kids = children.data?.pages.flatMap((p) => p.items) ?? [];
  const [zone, setZone] = useState<Zone>();
  const title = untitled(doc.title);
  const active = t.activeId === doc.id;
  const focusable = t.focusId === doc.id;
  const parent = doc.parentId ?? null;
  const editable = canEdit(doc.access);

  const onKeyDown = (e: KeyboardEvent<HTMLLIElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      router.push(pageHref(t.ws, doc.id));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (doc.hasChildren && !open) t.toggle(doc.id, true);
      else if (open && kids[0]) {
        e.stopPropagation();
        t.setFocusId(kids[0].id);
        e.currentTarget.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (open) t.toggle(doc.id, false);
      else {
        const up = e.currentTarget.parentElement?.closest<HTMLElement>('[role="treeitem"]');
        if (up) {
          t.setFocusId(up.dataset.id!);
          up.focus();
        }
      }
    }
  };

  const zoneFor = (e: DragEvent<HTMLDivElement>): Zone => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y < r.height * 0.25) return 'before';
    if (y > r.height * 0.75) return 'after';
    return editable ? 'inside' : y < r.height / 2 ? 'before' : 'after';
  };

  return (
    <li
      role="treeitem"
      data-id={doc.id}
      aria-level={level}
      aria-expanded={doc.hasChildren ? open : undefined}
      aria-selected={active}
      aria-label={title}
      tabIndex={focusable ? 0 : -1}
      onFocus={(e) => e.target === e.currentTarget && t.setFocusId(doc.id)}
      onKeyDown={onKeyDown}
      className="outline-none [&:focus-visible>div]:ring-2 [&:focus-visible>div]:ring-ring"
    >
      <div
        draggable={editable}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', doc.id);
          t.setDragging(doc);
        }}
        onDragEnd={() => {
          t.setDragging(undefined);
          setZone(undefined);
        }}
        onDragOver={(e) => {
          if (!t.dragging || t.dragging.id === doc.id) return;
          e.preventDefault();
          e.stopPropagation();
          setZone(zoneFor(e));
        }}
        onDragLeave={() => setZone(undefined)}
        onDrop={(e) => {
          const dragged = t.dragging;
          setZone(undefined);
          if (!dragged || dragged.id === doc.id) return;
          e.preventDefault();
          e.stopPropagation();
          const z = zoneFor(e);
          t.setDragging(undefined);
          if (z === 'inside') t.move(dragged, { parentId: doc.id });
          else if (z === 'before') t.move(dragged, { parentId: parent, beforeId: doc.id });
          else t.move(dragged, { parentId: parent, afterId: doc.id });
        }}
        className={cn(
          'group relative flex h-8 items-center gap-1 rounded-md pr-1 text-sm',
          active
            ? 'bg-surface font-medium text-foreground ring-1 ring-border'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground',
          zone === 'inside' && 'bg-primary/10 ring-1 ring-primary',
          t.dragging?.id === doc.id && 'opacity-50',
        )}
        style={{ paddingLeft: (level - 1) * 12 + 4 }}
      >
        {zone === 'before' && (
          <span className="absolute inset-x-1 top-0 h-0.5 rounded bg-primary" />
        )}
        {zone === 'after' && (
          <span className="absolute inset-x-1 bottom-0 h-0.5 rounded bg-primary" />
        )}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => doc.hasChildren && t.toggle(doc.id)}
          className={cn(
            'flex size-5 items-center justify-center rounded hover:bg-muted',
            !doc.hasChildren && 'invisible',
          )}
        >
          <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        </button>
        <Link
          href={pageHref(t.ws, doc.id)}
          tabIndex={-1}
          draggable={false}
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <DocIcon emoji={doc.iconEmoji} />
          <span className="truncate">{title}</span>
          {doc.visibility === 'PRIVATE' && <PrivateMark />}
        </Link>
        <PageMenu
          ws={t.ws}
          page={doc}
          triggerClassName={cn(
            !focusable &&
              'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
          )}
          onMoveUp={prev ? () => t.move(doc, { parentId: parent, beforeId: prev.id }) : undefined}
          onMoveDown={next ? () => t.move(doc, { parentId: parent, afterId: next.id }) : undefined}
        />
      </div>
      {open && doc.hasChildren && (
        <ul role="group" className="space-y-px">
          {children.isPending ? (
            <li
              role="none"
              className="py-1 text-xs text-muted-foreground"
              style={{ paddingLeft: level * 12 + 28 }}
            >
              Loading…
            </li>
          ) : (
            <Level docs={kids} level={level + 1} />
          )}
          {children.hasNextPage && <LoadMore onClick={() => void children.fetchNextPage()} />}
        </ul>
      )}
    </li>
  );
}
