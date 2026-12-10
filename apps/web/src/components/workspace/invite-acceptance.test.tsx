import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { router } from '@/test/render';
import { readInviteToken } from '@/lib/workspaces/invite-token';
import { body, mockApi, renderApp } from '@/test/workspace';
import { InviteAcceptance } from './invite-acceptance';

const TOKEN = 'tok_'.padEnd(43, 'x');
const preview = (status = 'PENDING') => ({
  workspace: { name: 'Acme Design' },
  inviterName: 'Olive Owner',
  role: 'EDITOR',
  emailHint: 'm***@example.com',
  status,
  expiresAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
});

function openLink(hash = `#token=${TOKEN}`) {
  window.history.replaceState(null, '', `/invite${hash}`);
}

describe('InviteAcceptance', () => {
  beforeEach(() => {
    router.replace.mockReset();
  });

  it('removes the token from the address bar and shows the invitation to signed-out visitors', async () => {
    openLink();
    const calls = mockApi(
      (url) => (url.pathname === '/api/v1/invitations/preview' ? json(200, preview()) : undefined),
      {
        signedIn: false,
      },
    );
    renderApp(<InviteAcceptance />, { requireAuth: false });
    expect(await screen.findByRole('heading', { name: 'Join Acme Design' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(body(calls.find((c) => c.url.endsWith('/preview'))!)).toEqual({ token: TOKEN });
    expect(screen.getByRole('link', { name: 'Sign in to accept' })).toHaveAttribute(
      'href',
      '/login?next=%2Finvite',
    );
    expect(readInviteToken()).toBe(TOKEN); // survives the trip through sign-in
  });

  it('accepting opens the workspace and forgets the token', async () => {
    openLink();
    const calls = mockApi((url) => {
      if (url.pathname === '/api/v1/invitations/preview') return json(200, preview());
      if (url.pathname === '/api/v1/invitations/accept')
        return json(200, {
          workspaceId: 'ws-1',
          slug: 'acme',
          role: 'EDITOR',
          alreadyMember: false,
        });
      if (url.pathname === '/api/v1/workspaces') return json(200, { items: [] });
      if (url.pathname === '/api/v1/me/invitations') return json(200, { items: [] });
      return undefined;
    });
    const user = userEvent.setup();
    renderApp(<InviteAcceptance />, { requireAuth: false });
    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/w/acme'));
    expect(readInviteToken()).toBeNull();
    // Restoring the session on load must not refetch (and remount) the invitation.
    expect(calls.filter((c) => c.url.endsWith('/preview'))).toHaveLength(1);
  });

  it('explains an address mismatch and offers to switch accounts', async () => {
    openLink();
    mockApi((url) => {
      if (url.pathname === '/api/v1/invitations/preview') return json(200, preview());
      if (url.pathname === '/api/v1/invitations/accept')
        return problem(403, 'INVITATION_EMAIL_MISMATCH');
      return undefined;
    });
    const user = userEvent.setup();
    renderApp(<InviteAcceptance />, { requireAuth: false });
    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect(
      await screen.findByText('This invitation is for a different address'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in with another account' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?next=%2Finvite'));
    expect(readInviteToken()).toBe(TOKEN);
  });

  it.each([
    ['EXPIRED', 'This invitation has expired'],
    ['REVOKED', 'This invitation was revoked'],
    ['ACCEPTED', 'This invitation was already used'],
  ])('a %s invitation shows its final state without actions', async (status, title) => {
    openLink();
    mockApi((url) =>
      url.pathname === '/api/v1/invitations/preview' ? json(200, preview(status)) : undefined,
    );
    renderApp(<InviteAcceptance />, { requireAuth: false });
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).not.toBeInTheDocument();
    await waitFor(() => expect(readInviteToken()).toBeNull());
  });

  it('an invitation revoked while open shows the revoked state', async () => {
    openLink();
    mockApi((url) => {
      if (url.pathname === '/api/v1/invitations/preview') return json(200, preview());
      if (url.pathname === '/api/v1/invitations/accept') return problem(410, 'INVITATION_REVOKED');
      return undefined;
    });
    const user = userEvent.setup();
    renderApp(<InviteAcceptance />, { requireAuth: false });
    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect(
      await screen.findByRole('heading', { name: 'This invitation was revoked' }),
    ).toBeInTheDocument();
  });

  it('unknown and malformed links are invalid', async () => {
    openLink();
    mockApi((url) =>
      url.pathname === '/api/v1/invitations/preview'
        ? problem(404, 'INVITATION_NOT_FOUND')
        : undefined,
    );
    const { unmount } = renderApp(<InviteAcceptance />, { requireAuth: false });
    expect(
      await screen.findByRole('heading', { name: "This invitation link isn't valid" }),
    ).toBeInTheDocument();
    unmount();

    openLink('#token=short');
    const calls = mockApi(() => undefined);
    renderApp(<InviteAcceptance />, { requireAuth: false });
    expect(
      await screen.findByRole('heading', { name: "This invitation link isn't valid" }),
    ).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/preview'))).toBe(false);
  });
});
