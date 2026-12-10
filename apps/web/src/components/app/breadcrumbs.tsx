'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { Fragment } from 'react';

export interface Crumb {
  label: string;
  href?: string;
}

const SECTION: Record<string, string> = {
  documents: 'Documents',
  members: 'Members',
  invitations: 'Invitations',
  activity: 'Activity',
  settings: 'Settings',
  general: 'General',
  security: 'Security',
  danger: 'Danger zone',
  profile: 'Profile',
  new: 'New workspace',
  deleted: 'Deleted workspaces',
};

/** Breadcrumb trail from the URL; the workspace segment shows its name. */
export function crumbsFor(pathname: string, workspaceName?: string): Crumb[] {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'w' && parts[1]) {
    const base = `/w/${parts[1]}`;
    const out: Crumb[] = [{ label: workspaceName ?? parts[1], href: base }];
    if (parts.length === 2) out.push({ label: 'Overview' });
    let href = base;
    parts.slice(2).forEach((p, i, arr) => {
      href += `/${p}`;
      out.push({ label: SECTION[p] ?? p, ...(i < arr.length - 1 ? { href } : {}) });
    });
    return out;
  }
  if (parts[0] === 'settings') {
    return [{ label: 'Account' }, { label: SECTION[parts[1] ?? 'profile'] ?? 'Settings' }];
  }
  if (parts[0] === 'app' && parts[1])
    return [{ label: 'Home', href: '/app' }, { label: SECTION[parts[1]] ?? parts[1] }];
  return [{ label: 'Home' }];
}

export function Breadcrumbs({ items }: { items: Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1 text-sm">
        {items.map((c, i) => {
          const last = i === items.length - 1;
          return (
            <Fragment key={`${c.label}-${i}`}>
              {i > 0 && (
                // Only the current page shows on small screens, so its separator hides too.
                <ChevronRight
                  className="hidden size-3.5 shrink-0 text-muted-foreground/70 sm:block"
                  aria-hidden="true"
                />
              )}
              <li
                className={
                  last ? 'min-w-0 truncate font-medium' : 'hidden min-w-0 truncate sm:block'
                }
              >
                {c.href && !last ? (
                  <Link
                    href={c.href}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {c.label}
                  </Link>
                ) : (
                  <span aria-current={last ? 'page' : undefined}>{c.label}</span>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
