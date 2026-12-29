'use client';

import { CloudOff } from 'lucide-react';
import { CONNECTION_NOTICE_ID } from '@/components/ui/server-action';
import { useConnectivity } from '@/lib/net/connectivity';

/**
 * Says that what is on screen is not backed by the server right now (Phase 6 M3). Shown until the
 * server has confirmed the session again, not just until the network is back. It makes no promise
 * about changes being stored: each page's own status says that.
 */
export function ConnectionBanner() {
  const connection = useConnectivity();
  if (connection === 'online') return null;
  return (
    <div
      id={CONNECTION_NOTICE_ID}
      role="status"
      data-connection={connection}
      className="flex items-start gap-2.5 border-b border-border bg-muted px-4 py-2 text-sm text-foreground sm:px-6"
    >
      <CloudOff className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p>
        <strong className="font-medium">Offline: not verified.</strong>{' '}
        {connection === 'verifying'
          ? 'Reconnecting and checking your access…'
          : 'You can keep editing the page you have open, and read pages this device has a copy of. Nothing is saved to the server, and sharing, invitations, uploads and other changes are unavailable, until you are back online and your access is confirmed.'}
      </p>
    </div>
  );
}
