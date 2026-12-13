'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { Fragment } from 'react';

export interface Crumb {
  label: string;
  href?: string;
}

const SECTION: Record<string, string> = {
  documents: 'Pages',
  trash: 'Trash',
  private: 'Private pages',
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

/** A page's place: its ancestors you can see (top level first) and its own title. */
export interface DocumentTrail {
  path: { id: string; title: string }[];
  title: string;
}

/**
 * Breadcrumb trail from the URL; the workspace segment shows its name. On a page (/w/x/d/id) the
 * trail is Pages, then the page's path and title once loaded (`doc`); ancestors you can't see are
 * left out by the API.
 */
export function crumbsFor(pathname: string, workspaceName?: string, doc?: DocumentTrail): Crumb[] {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'w' && parts[1]) {
    const base = `/w/${parts[1]}`;
    const out: Crumb[] = [{ label: workspaceName ?? parts[1], href: base }];
    if (parts[2] === 'd' && parts[3]) {
      out.push({ label: 'Pages', href: `${base}/documents` });
      for (const p of doc?.path ?? []) {
        if (p.id !== parts[3])
          out.push({ label: p.title || 'Untitled', href: `${base}/d/${p.id}` });
      }
      out.push({ label: doc ? doc.title || 'Untitled' : 'Page' });
      return out;
    }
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
