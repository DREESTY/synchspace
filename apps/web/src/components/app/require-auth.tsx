'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FullPageSpinner } from '@/components/ui/spinner';
import { useAuth } from '@/lib/auth/auth-context';
import { useServerReady } from '@/lib/net/connectivity';

/**
 * Client-side gate: tokens live in memory, so the session is known only in the browser.
 *
 * A session that ends while offline (Phase 6 M3) locks the app in place: nothing of the user stays
 * on screen, and the sign-in page is opened once it can be loaded and used.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status, endReason, retry } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const ready = useServerReady();

  useEffect(() => {
    if (status !== 'anonymous' || !ready) return;
    const next = `next=${encodeURIComponent(pathname)}`;
    router.replace(
      endReason === 'logout'
        ? '/login?notice=signed-out'
        : endReason === 'expired'
          ? `/login?notice=expired&${next}`
          : endReason === 'switched'
            ? '/login?notice=switched' // not `next`: that page was the other account's
            : `/login?${next}`,
    );
  }, [status, endReason, pathname, ready, router]);

  if (status === 'authenticated') return <>{children}</>;
  if (status === 'anonymous' && !ready) {
    return (
      <main id="main" className="mx-auto max-w-md px-4 py-24">
        <Alert
          tone="info"
          title={endReason === 'logout' ? "You're signed out" : 'Your session has ended'}
        >
          <p>
            You&apos;re offline. Signing in needs a connection: the sign-in page opens as soon as
            you&apos;re back online.
          </p>
          {endReason !== 'logout' && (
            <p className="mt-2">
              Changes that had not synced are kept for your account. Keep this tab open: they sync
              after you sign in again.
            </p>
          )}
        </Alert>
      </main>
    );
  }
  if (status === 'error') {
    return (
      <div className="mx-auto max-w-md px-4 py-24">
        <Alert tone="error" title="We couldn't reach SyncSpace">
          <p>Your session is probably fine. Check your connection and try again.</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={retry}>
            Try again
          </Button>
        </Alert>
      </div>
    );
  }
  return <FullPageSpinner label="Loading your workspace" />;
}
