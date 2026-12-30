'use client';

import * as D from '@radix-ui/react-dialog';
import { Menu as MenuIcon, X } from 'lucide-react';
import { useParams, usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { SetAside } from '@/components/recovery/set-aside-panel';
import { useAuth } from '@/lib/auth/auth-context';
import { useDocument } from '@/lib/documents/hooks';
import { useRevalidation } from '@/lib/local/use-revalidation';
import { useWorkspace } from '@/lib/workspaces/hooks';
import { Breadcrumbs, crumbsFor } from './breadcrumbs';
import { ConnectionBanner } from './connection-banner';
import { Notifications } from './notifications';
import { OfflineLinks } from './offline-links';
import { RequireAuth } from './require-auth';
import { SidebarContent } from './sidebar';
import { ThemeToggle } from './theme-toggle';

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <ShellFrame>{children}</ShellFrame>
    </RequireAuth>
  );
}

/**
 * Sidebar layout. Desktop (lg+): fixed sidebar. Smaller screens: the same sidebar in a modal
 * drawer opened from the top bar, closed on navigation.
 */
function ShellFrame({ children }: { children: ReactNode }) {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params?.slug === 'string' ? params.slug : undefined;
  const pathname = usePathname();
  const ws = useWorkspace(slug ?? '');
  const workspace = slug && ws.data ? ws.data : undefined;
  const docId = /^\/w\/[^/]+\/d\/([^/]+)/.exec(pathname)?.[1];
  // Shared with the page itself (same query), so this costs no extra request.
  const doc = useDocument(workspace?.id, docId);
  const { user } = useAuth();
  useRevalidation(user?.id ?? null);
  const [drawer, setDrawer] = useState(false);
  useEffect(() => setDrawer(false), [pathname]);

  return (
    <div className="min-h-screen lg:pl-64">
      <aside
        className="fixed inset-y-0 left-0 z-30 hidden w-64 border-r border-border bg-sidebar lg:block"
        aria-label="Sidebar"
      >
        <SidebarContent workspace={workspace} slug={slug} />
      </aside>

      <D.Root open={drawer} onOpenChange={setDrawer}>
        <D.Portal>
          <D.Overlay className="animate-overlay fixed inset-0 z-40 bg-black/40 lg:hidden" />
          <D.Content
            className="animate-drawer fixed inset-y-0 left-0 z-50 w-[min(18rem,85vw)] border-r border-border bg-sidebar shadow-xl focus:outline-none lg:hidden"
            aria-describedby={undefined}
          >
            <D.Title className="sr-only">Navigation</D.Title>
            <div className="flex h-full flex-col">
              <div className="flex justify-end px-3 pt-3">
                <D.Close className="rounded-md p-1 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <X className="size-4" aria-hidden="true" />
                  <span className="sr-only">Close navigation</span>
                </D.Close>
              </div>
              <div className="min-h-0 flex-1">
                <SidebarContent workspace={workspace} slug={slug} />
              </div>
            </div>
          </D.Content>
        </D.Portal>
      </D.Root>

      <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-background/80 px-4 backdrop-blur sm:px-6">
        <button
          type="button"
          onClick={() => setDrawer(true)}
          className="-ml-1.5 flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
          aria-label="Open navigation"
          aria-expanded={drawer}
        >
          <MenuIcon className="size-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <Breadcrumbs
            items={crumbsFor(
              pathname,
              workspace?.name,
              doc.data ? { path: doc.data.path, title: doc.data.title } : undefined,
            )}
          />
        </div>
        <Notifications />
        <ThemeToggle />
      </header>
      <OfflineLinks />
      <ConnectionBanner />
      <SetAside />
      <main id="main" className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-8 lg:px-10">
        {children}
      </main>
    </div>
  );
}
