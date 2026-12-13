'use client';

import { useEffect, useState } from 'react';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { UserAvatar } from '@/components/workspace/avatars';
import { cn } from '@/lib/cn';

/**
 * Presence colours: plain hex (the server accepts only `#rrggbb`), readable on light and dark,
 * picked from the user id so a person keeps their colour everywhere.
 */
const CURSOR_COLORS = [
  '#e11d48',
  '#d97706',
  '#059669',
  '#0284c7',
  '#7c3aed',
  '#c026d3',
  '#0d9488',
  '#4f46e5',
];

export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return CURSOR_COLORS[h % CURSOR_COLORS.length]!;
}

export interface Collaborator {
  clientId: number;
  userId: string;
  color: string;
}

/**
 * Who else has this page open: from Yjs awareness, where the server stamps each entry with the
 * connection's verified user id. The name shown is the one this app knows for that id (workspace
 * members), never one a client claimed. The same person in two tabs shows once.
 */
export function useCollaborators(
  provider: HocuspocusProvider | undefined,
  meClientId: number | undefined,
) {
  const [list, setList] = useState<Collaborator[]>([]);
  useEffect(() => {
    const awareness = provider?.awareness;
    if (!awareness) return;
    const read = () => {
      const seen = new Map<string, Collaborator>();
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === meClientId) return;
        const user = (state as { user?: { id?: unknown; color?: unknown } }).user;
        if (typeof user?.id !== 'string' || seen.has(user.id)) return;
        seen.set(user.id, { clientId, userId: user.id, color: colorFor(user.id) });
      });
      setList([...seen.values()]);
    };
    read();
    awareness.on('change', read);
    return () => awareness.off('change', read);
  }, [provider, meClientId]);
  return list;
}

export function PresenceBar({
  people,
  nameOf,
  meId,
}: {
  people: Collaborator[];
  nameOf: (id: string) => string;
  meId: string | undefined;
}) {
  const others = people.filter((p) => p.userId !== meId);
  if (others.length === 0) return null;
  const shown = others.slice(0, 4);
  const names = others.map((p) => nameOf(p.userId));
  const label = `Also here: ${names.join(', ')}`;
  return (
    <div className="flex items-center" role="group" aria-label={label} title={names.join(', ')}>
      <ul className="flex -space-x-1.5">
        {shown.map((p) => (
          <li key={p.userId} className="rounded-full ring-2 ring-background">
            <span className="relative block">
              <UserAvatar id={p.userId} name={nameOf(p.userId)} size="sm" />
              <span
                aria-hidden="true"
                className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background"
                style={{ backgroundColor: p.color }}
              />
            </span>
          </li>
        ))}
      </ul>
      {others.length > shown.length && (
        <span className={cn('ml-2 text-xs text-muted-foreground')}>
          +{others.length - shown.length}
        </span>
      )}
    </div>
  );
}
