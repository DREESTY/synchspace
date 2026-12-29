'use client';

import * as P from '@radix-ui/react-popover';
import { Check, ChevronsUpDown, Plus, Search } from 'lucide-react';
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { WorkspaceAvatar } from '@/components/workspace/avatars';
import type { WorkspaceSummary } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { useSwitchWorkspace, useWorkspaces } from '@/lib/workspaces/hooks';
import { getConnectivity } from '@/lib/net/connectivity';
import { ROLE_LABEL } from '@/lib/workspaces/model';
import { useOfflineAwarePush } from './offline-links';

/**
 * Lists only what GET /workspaces returns, i.e. workspaces the user is an active member of.
 * Listbox pattern: type to filter, arrows to move, Enter to open.
 */
export function WorkspaceSwitcher({ currentSlug }: { currentSlug?: string | undefined }) {
  const { data, isPending, isError, refetch } = useWorkspaces();
  const switchTo = useSwitchWorkspace();
  const push = useOfflineAwarePush();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const items = data?.items ?? [];
  const current = items.find((w) => w.slug === currentSlug);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? items.filter((w) => w.name.toLowerCase().includes(q) || w.slug.includes(q)) : items;
  }, [items, filter]);

  const go = (w: WorkspaceSummary) => {
    setOpen(false);
    // Only a preference (which workspace opens first): not worth an error offline.
    if (w.slug !== currentSlug && getConnectivity() === 'online') switchTo.mutate(w.id);
    push(`/w/${w.slug}`);
  };
  const create = () => {
    setOpen(false);
    push('/app/new');
  };

  const onKey = (e: KeyboardEvent) => {
    const max = shown.length; // index `max` is "Create workspace"
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => (i + 1) % (max + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (i - 1 + max + 1) % (max + 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active < max) go(shown[active]!);
      else create();
    }
  };

  if (isPending) {
    return (
      <div
        className="flex items-center gap-2.5 px-2 py-1.5"
        role="status"
        aria-label="Loading workspaces"
      >
        <Skeleton className="size-7 rounded-lg" />
        <Skeleton className="h-4 flex-1" />
      </div>
    );
  }

  return (
    <P.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          setFilter('');
          setActive(
            Math.max(
              0,
              items.findIndex((w) => w.slug === currentSlug),
            ),
          );
        }
      }}
    >
      <P.Trigger
        className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
        // The name holds what the button shows, in order (WCAG 2.5.3 label in name).
        aria-label={
          current
            ? `Workspace: ${current.name}, ${ROLE_LABEL[current.role]}. Switch workspace`
            : `SyncSpace, ${isError ? "Couldn't load workspaces" : 'Choose a workspace'}`
        }
      >
        {current ? (
          <WorkspaceAvatar
            name={current.name}
            avatarUrl={current.avatarUrl}
            iconEmoji={current.iconEmoji}
            iconColor={current.iconColor}
            size="sm"
            className="size-7"
          />
        ) : (
          <span
            className="flex size-7 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-foreground before:content-['S']"
            aria-hidden="true"
          />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">
            {current?.name ?? 'SyncSpace'}
          </span>{' '}
          <span className="block truncate text-xs text-muted-foreground">
            {current
              ? ROLE_LABEL[current.role]
              : isError
                ? "Couldn't load workspaces"
                : 'Choose a workspace'}
          </span>
        </span>
        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </P.Trigger>
      <P.Portal>
        <P.Content
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="animate-menu shadow-elevated z-50 w-[min(18rem,calc(100vw-1rem))] rounded-lg border border-border bg-surface p-1"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).querySelector('input')?.focus();
          }}
        >
          <div className="flex items-center gap-2 border-b border-border px-2 pb-1.5 pt-0.5">
            <Search className="size-4 text-muted-foreground" aria-hidden="true" />
            <input
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKey}
              placeholder="Find a workspace…"
              aria-label="Find a workspace"
              role="combobox"
              aria-expanded="true"
              aria-controls="ws-switcher-list"
              aria-activedescendant={`ws-opt-${active}`}
              className="h-8 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          {isError ? (
            <div className="px-2.5 py-3 text-sm text-muted-foreground">
              Couldn&apos;t load your workspaces.{' '}
              <button
                type="button"
                className="font-medium text-primary hover:underline"
                onClick={() => refetch()}
              >
                Retry
              </button>
            </div>
          ) : (
            <ul
              id="ws-switcher-list"
              ref={listRef}
              role="listbox"
              aria-label="Workspaces"
              className="max-h-72 overflow-y-auto py-1"
            >
              {shown.length === 0 && (
                <li className="px-2.5 py-2 text-sm text-muted-foreground">
                  {items.length === 0 ? 'No workspaces yet' : 'No matches'}
                </li>
              )}
              {shown.map((w, i) => (
                <li
                  key={w.id}
                  id={`ws-opt-${i}`}
                  role="option"
                  aria-selected={w.slug === currentSlug}
                  onClick={() => go(w)}
                  onMouseMove={() => setActive(i)}
                  className={cn(
                    'flex cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm',
                    active === i && 'bg-muted',
                  )}
                >
                  <WorkspaceAvatar
                    name={w.name}
                    avatarUrl={w.avatarUrl}
                    iconEmoji={w.iconEmoji}
                    iconColor={w.iconColor}
                    size="sm"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{w.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {ROLE_LABEL[w.role]} · {w.memberCount}{' '}
                      {w.memberCount === 1 ? 'member' : 'members'}
                    </span>
                  </span>
                  {w.slug === currentSlug && (
                    <Check className="size-4 text-primary" aria-hidden="true" />
                  )}
                </li>
              ))}
              <li
                id={`ws-opt-${shown.length}`}
                role="option"
                aria-selected={false}
                onClick={create}
                onMouseMove={() => setActive(shown.length)}
                className={cn(
                  'mt-1 flex cursor-default items-center gap-2.5 rounded-md border-t border-border px-2 py-2 text-sm text-muted-foreground',
                  active === shown.length && 'bg-muted text-foreground',
                )}
              >
                <span className="flex size-6 items-center justify-center rounded-md border border-dashed border-border">
                  <Plus className="size-3.5" aria-hidden="true" />
                </span>
                Create workspace
              </li>
            </ul>
          )}
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
