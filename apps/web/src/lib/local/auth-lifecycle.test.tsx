/**
 * The local store follows the session (Phase 6 M1): the real AuthProvider, UserMenu and
 * `localData`, on fake-indexeddb. Backend calls are mocked at fetch, as in the other auth tests.
 */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
// First: registers the next/navigation mock before any component module loads it.
import { renderWithAuth } from '@/test/render';
import { UserMenu } from '@/components/app/user-menu';
import { ToastProvider } from '@/components/ui/toast';
import { useAuth } from '@/lib/auth/auth-context';
import { broadcast } from '@/lib/auth/session';
import { clearAccessToken } from '@/lib/auth/token-store';
import { json, mockFetch } from '@/test/fetch-mock';
import { listDatabases } from './idb';
import { localData } from './local-data';
import { LocalUserStore, userDbName } from './user-store';

const userA = {
  id: 'user-a',
  email: 'a@example.com',
  username: 'a',
  fullName: 'Ada',
  emailVerified: true,
};
const userB = { ...userA, id: 'user-b', email: 'b@example.com', username: 'b', fullName: 'Bo' };
const sessionFor = (user: typeof userA) => ({
  accessToken: `at-${user.id}`,
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  user,
});

let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  clearAccessToken(); // a new page starts without the previous test's token
  localData.close();
  document.cookie = 'ss_csrf=c; path=/';
});

const stored = async (userId: string) =>
  (await listDatabases(factory))?.includes(userDbName(userId)) ?? false;

const update = () => {
  const d = new Y.Doc();
  d.getText('t').insert(0, 'private text');
  return Y.encodeStateAsUpdate(d);
};

let auth: ReturnType<typeof useAuth>;
function Probe() {
  auth = useAuth();
  return <span>{auth.user ? `signed in as ${auth.user.id}` : 'signed out'}</span>;
}

/** Signed in as `user`, with a local store holding one page (unsynced or not). */
async function signedInWithStore(user: typeof userA, unsynced: boolean) {
  mockFetch((url) => {
    if (url.endsWith('/logout')) {
      document.cookie = 'ss_csrf=; Max-Age=0; path=/'; // what the server's response does
      return new Response(null, { status: 204 });
    }
    return json(200, sessionFor(user));
  });
  renderWithAuth(
    <ToastProvider>
      <Probe />
      <UserMenu />
    </ToastProvider>,
  );
  await screen.findByText(`signed in as ${user.id}`);
  const store = (await localData.storeFor(user.id, { create: true }))!;
  await store.appendUpdate('d1', 'w1', update(), unsynced);
  return store;
}

async function clickSignOut() {
  const ue = userEvent.setup();
  await ue.click(screen.getByRole('button', { name: /Account menu/ }));
  await ue.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  return ue;
}

describe('sign-out from the account menu', () => {
  it('no unsynced changes: signs out at once and deletes the local store', async () => {
    const store = await signedInWithStore(userA, false);
    await clickSignOut();
    await screen.findByText('signed out');
    expect(store.closed).toBe(true);
    await waitFor(async () => expect(await stored('user-a')).toBe(false));
  });

  it('unsynced changes: asks first; confirming deletes them from this device', async () => {
    await signedInWithStore(userA, true);
    const ue = await clickSignOut();
    expect(await screen.findByText('Sign out with unsaved changes?')).toBeInTheDocument();
    expect(
      screen.getByText(/deleted from this device and lost/, { exact: false }),
    ).toBeInTheDocument();
    await ue.click(screen.getByRole('button', { name: 'Sign out anyway' }));
    await screen.findByText('signed out');
    await waitFor(async () => expect(await stored('user-a')).toBe(false));
  });

  it('unsynced changes: cancelling keeps the session and the store', async () => {
    await signedInWithStore(userA, true);
    const ue = await clickSignOut();
    await ue.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('signed in as user-a')).toBeInTheDocument();
    expect(await stored('user-a')).toBe(true);
    expect(await localData.unsyncedPages('user-a')).toBe(1);
  });
});

describe('other ways a session ends', () => {
  it('a sign-out without confirmation (switching account from an invitation) keeps unsynced changes', async () => {
    const store = await signedInWithStore(userA, true);
    await act(() => auth.logout());
    expect(store.closed).toBe(true);
    expect(await stored('user-a')).toBe(true);
    expect(await localData.unsyncedPages('user-a')).toBe(1);
  });

  it('…and deletes a store with nothing unsynced', async () => {
    await signedInWithStore(userA, false);
    await act(() => auth.logout());
    expect(await stored('user-a')).toBe(false);
  });

  it('a sign-out in another tab closes this tab’s store at once', async () => {
    const store = await signedInWithStore(userA, false);
    // BroadcastChannel delivers to other instances: post from a second channel, as a tab would.
    act(() => broadcast({ type: 'logout' }));
    await screen.findByText('signed out');
    expect(store.closed).toBe(true);
    expect(localData.currentUserId).toBeNull();
  });

  it('the session ending (token cleared: expiry, revocation) closes the store but keeps it', async () => {
    const store = await signedInWithStore(userA, true);
    act(() => clearAccessToken());
    await screen.findByText('signed out');
    expect(store.closed).toBe(true);
    expect(await stored('user-a')).toBe(true);
  });

  it('another user signing in closes the first user’s store; they share nothing', async () => {
    const storeA = await signedInWithStore(userA, true);
    mockFetch((url) =>
      url.endsWith('/login') ? json(200, sessionFor(userB)) : json(200, sessionFor(userB)),
    );
    await act(() => auth.login({ email: 'b@example.com', password: 'x', rememberMe: false }));
    await screen.findByText('signed in as user-b');
    expect(storeA.closed).toBe(true);
    const storeB = (await localData.storeFor('user-b', { create: true }))!;
    expect(await storeB.listDocs()).toEqual([]);
    expect(await storeB.loadDoc('d1')).toBeNull();
    expect(await stored('user-a')).toBe(true); // A's session ended without sign-out: kept, closed
  });
});

describe('retention at sign-in', () => {
  it('sweeps other users’ stores unopened for over 30 days', async () => {
    const old = (await LocalUserStore.open({
      factory,
      userId: 'someone-else',
      create: () => true,
      now: () => Date.now() - 31 * 86_400_000,
    }))!;
    await old.appendUpdate('d1', 'w1', update(), false);
    old.close();
    await signedInWithStore(userA, false);
    await waitFor(async () => expect(await stored('someone-else')).toBe(false));
  });
});
