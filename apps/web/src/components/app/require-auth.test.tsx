import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, mockFetch, problem } from '@/test/fetch-mock';
import { nav, renderWithAuth, router } from '@/test/render';
import { RequireAuth } from './require-auth';

const session = {
  accessToken: 'at-1',
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
  user: {
    id: 'u',
    email: 'ada@example.com',
    username: 'ada',
    fullName: 'Ada',
    emailVerified: true,
  },
};

describe('RequireAuth (page reload behaviour)', () => {
  beforeEach(() => {
    router.replace.mockReset();
    nav.pathname = '/settings/security';
  });

  it('restores the session from the refresh cookie on load', async () => {
    document.cookie = 'ss_csrf=c; path=/';
    const calls = mockFetch(() => json(200, session));
    renderWithAuth(<RequireAuth>secret area</RequireAuth>);
    expect(screen.getByRole('status')).toHaveTextContent('Loading your workspace');
    expect(await screen.findByText('secret area')).toBeInTheDocument();
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/auth/refresh']);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('sends signed-out visitors to login with a return path', async () => {
    mockFetch(() => problem(401, 'INVALID_REFRESH_TOKEN'));
    renderWithAuth(<RequireAuth>secret area</RequireAuth>);
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith('/login?next=%2Fsettings%2Fsecurity'),
    );
    expect(screen.queryByText('secret area')).not.toBeInTheDocument();
  });

  it('does not sign the user out when the server is unreachable, and can retry', async () => {
    document.cookie = 'ss_csrf=c; path=/';
    let fail = true;
    mockFetch(() => (fail ? Promise.reject(new TypeError('offline')) : json(200, session)));
    renderWithAuth(<RequireAuth>secret area</RequireAuth>);
    // after the refresh client's own automatic retries (~1.25 s)
    expect(
      await screen.findByText("We couldn't reach SyncSpace", undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('secret area')).toBeInTheDocument();
  });
});

describe('RequireAuth after a session ends', () => {
  beforeEach(() => {
    router.replace.mockReset();
    nav.pathname = '/app';
    document.cookie = 'ss_csrf=c; path=/';
  });

  it('an intentional sign-out lands on login with the signed-out notice', async () => {
    mockFetch((url) =>
      url.endsWith('/logout') ? new Response(null, { status: 204 }) : json(200, session),
    );
    const { useAuth } = await import('@/lib/auth/auth-context');
    function SignOut() {
      const { logout } = useAuth();
      return <button onClick={() => void logout()}>out</button>;
    }
    renderWithAuth(
      <RequireAuth>
        <SignOut />
      </RequireAuth>,
    );
    await userEvent.setup().click(await screen.findByRole('button', { name: 'out' }));
    await waitFor(() =>
      expect(router.replace).toHaveBeenLastCalledWith('/login?notice=signed-out'),
    );
    expect(router.replace).toHaveBeenCalledTimes(1);
  });

  it('a session revoked elsewhere is reported as ended, with a way back', async () => {
    mockFetch((url) => (url.endsWith('/auth/refresh') ? json(200, session) : json(200, {})));
    const store = await import('@/lib/auth/token-store');
    renderWithAuth(<RequireAuth>inside</RequireAuth>);
    expect(await screen.findByText('inside')).toBeInTheDocument();
    store.clearAccessToken(); // e.g. refresh rejected after reuse detection
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith('/login?notice=expired&next=%2Fapp'),
    );
  });
});
