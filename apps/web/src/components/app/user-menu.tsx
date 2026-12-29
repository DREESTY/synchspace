'use client';

import { ChevronsUpDown, LogOut, Settings, User } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useServerReady } from '@/lib/net/connectivity';
import { UserAvatar } from '@/components/workspace/avatars';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { useAuth } from '@/lib/auth/auth-context';
import { hasUnsavedChanges } from '@/lib/collab/session';
import { localData } from '@/lib/local/local-data';
import { useOfflineAwarePush } from './offline-links';

/** Account menu at the bottom of the sidebar. */
export function UserMenu() {
  const { user, logout } = useAuth();
  const push = useOfflineAwarePush();
  const ready = useServerReady();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [unsynced, setUnsynced] = useState(true);
  if (!user) return null;
  // RequireAuth sends the signed-out user to /login?notice=signed-out.
  const signOut = async (discardUnsynced: boolean) => {
    setBusy(true);
    await logout({ discardUnsynced });
  };
  // Changes the server hasn't confirmed (in an open page, or stored on this device) are lost
  // when signing out deletes this device's copy: ask first. Unknown counts as some.
  const requestSignOut = async () => {
    const stored = await localData.unsyncedPages(user.id);
    setUnsynced(hasUnsavedChanges() || stored !== 0);
    if (hasUnsavedChanges() || stored !== 0 || !ready) setConfirm(true);
    else void signOut(false);
  };
  return (
    <>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={unsynced ? 'Sign out with unsaved changes?' : 'Sign out while offline?'}
        description={[
          unsynced &&
            "Some changes haven't reached the server yet. If you sign out now, they are deleted from this device and lost.",
          !ready &&
            "You're offline, so the server can't be told: this browser is signed out, but the session stays in your list of devices until it expires or you end it under Account security.",
        ]
          .filter(Boolean)
          .join(' ')}
        needsServer={false}
        confirmLabel="Sign out anyway"
        busy={busy}
        onConfirm={() => void signOut(unsynced)}
      />
      <Menu>
        <MenuTrigger
          className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
          // The name holds what the button shows, in order (WCAG 2.5.3 label in name).
          aria-label={`Account menu: ${user.fullName}, ${user.email}`}
        >
          <UserAvatar id={user.id} name={user.fullName} size="sm" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{user.fullName}</span>{' '}
            <span className="block truncate text-xs text-muted-foreground">{user.email}</span>
          </span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </MenuTrigger>
        <MenuContent align="start" side="top" className="w-60">
          <MenuItem icon={<User />} onSelect={() => push('/settings/profile')}>
            Profile
          </MenuItem>
          <MenuItem icon={<Settings />} onSelect={() => push('/settings/security')}>
            Account security
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={<LogOut />} disabled={busy} onSelect={() => void requestSignOut()}>
            {busy ? 'Signing out…' : 'Sign out'}
          </MenuItem>
        </MenuContent>
      </Menu>
    </>
  );
}
