'use client';

import { ChevronsUpDown, LogOut, Settings, User } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { UserAvatar } from '@/components/workspace/avatars';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { useAuth } from '@/lib/auth/auth-context';
import { hasUnsavedChanges } from '@/lib/collab/session';
import { localData } from '@/lib/local/local-data';

/** Account menu at the bottom of the sidebar. */
export function UserMenu() {
  const { user, logout } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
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
    if (hasUnsavedChanges() || stored !== 0) setConfirm(true);
    else void signOut(false);
  };
  return (
    <>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Sign out with unsaved changes?"
        description="Some changes haven't reached the server yet. If you sign out now, they are deleted from this device and lost."
        confirmLabel="Sign out anyway"
        busy={busy}
        onConfirm={() => void signOut(true)}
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
          <MenuItem icon={<User />} onSelect={() => router.push('/settings/profile')}>
            Profile
          </MenuItem>
          <MenuItem icon={<Settings />} onSelect={() => router.push('/settings/security')}>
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
