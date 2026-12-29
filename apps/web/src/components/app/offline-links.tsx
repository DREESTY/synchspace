'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect } from 'react';
import { useToast } from '@/components/ui/toast';
import { getConnectivity } from '@/lib/net/connectivity';
import { canOpenOffline, recordVisited } from '@/lib/net/visited';

const REFUSED = {
  tone: 'info',
  title: 'Not available offline',
  description: "You haven't opened this in this tab yet, so it needs a connection.",
} as const;

/** `router.push` for places outside a link: offline, only to what this tab already opened. */
export function useOfflineAwarePush(): (href: string) => void {
  const router = useRouter();
  const { toast } = useToast();
  return useCallback(
    (href) => {
      if (getConnectivity() === 'offline' && !canOpenOffline(href)) toast(REFUSED);
      else router.push(href);
    },
    [router, toast],
  );
}

/**
 * Offline, following a link to a route this tab never opened would leave the app for the browser's
 * own error page, and take the open page with it (Phase 6 M3). Such a click is stopped and
 * explained instead. (Opening the app itself offline needs the service worker: M7.)
 */
export function OfflineLinks() {
  const pathname = usePathname();
  const { toast } = useToast();
  useEffect(() => recordVisited(pathname), [pathname]);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (getConnectivity() !== 'offline' || e.button !== 0) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || a.target === '_blank' || a.origin !== window.location.origin) return;
      if (a.pathname === window.location.pathname || canOpenOffline(a.href)) return;
      e.preventDefault();
      e.stopPropagation();
      toast(REFUSED);
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, [toast]);
  return null;
}
