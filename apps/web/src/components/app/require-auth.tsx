'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FullPageSpinner } from '@/components/ui/spinner';
import { useAuth } from '@/lib/auth/auth-context';

/** Client-side gate: tokens live in memory, so the session is known only in the browser. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status, endReason, retry } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (status !== 'anonymous') return;
    const next = `next=${encodeURIComponent(pathname)}`;
    router.replace(
      endReason === 'logout'
        ? '/login?notice=signed-out'
        : endReason === 'expired'
          ? `/login?notice=expired&${next}`
          : `/login?${next}`,
    );
  }, [status, endReason, pathname, router]);

  if (status === 'authenticated') return <>{children}</>;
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
