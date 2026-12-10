import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import '@/test/render';
import type { Role } from '@/lib/api/types';
import {
  body,
  method,
  mockApi,
  renderApp,
  routes,
  workspace,
  workspaceRoutes,
} from '@/test/workspace';
import { InviteDialog } from './invite-dialog';

function setup(role: Role, onCreate: (b: { email: string; role: string }) => Response) {
  const calls = mockApi(
    routes(workspaceRoutes(workspace(role)), (url, init) =>
      url.pathname.endsWith('/invitations') && init.method === 'POST'
        ? onCreate(JSON.parse(String(init.body)) as { email: string; role: string })
        : undefined,
    ),
  );
  const onOpenChange = vi.fn();
  renderApp(<InviteDialog open onOpenChange={onOpenChange} />, { slug: 'acme' });
  return { calls, onOpenChange };
}

describe('InviteDialog', () => {
  it('offers only the roles this member may invite, defaulting to the workspace default', async () => {
    setup('ADMIN', () => json(500));
    const select = await screen.findByLabelText('Role');
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Editor', 'Viewer']);
    expect(select).toHaveValue('EDITOR');
  });

  it('shows duplicate-invitation errors on the email field', async () => {
    const { onOpenChange } = setup('OWNER', () => problem(409, 'INVITATION_PENDING'));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email address'), 'vera@example.com');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(
      await screen.findByText('This address already has a pending invitation.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toHaveAttribute('aria-invalid', 'true');
    await waitFor(() => expect(screen.getByLabelText('Email address')).toHaveFocus());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('rejects an invalid email locally', async () => {
    const { calls } = setup('OWNER', () => json(500));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email address'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Email address')).toHaveAttribute('aria-invalid', 'true'),
    );
    expect(calls.some((c) => method(c) === 'POST' && c.url.endsWith('/invitations'))).toBe(false);
  });

  it('sends the invitation with the chosen role and closes', async () => {
    const { calls, onOpenChange } = setup('OWNER', (b) =>
      json(201, {
        id: 'i1',
        email: b.email,
        role: b.role,
        status: 'PENDING',
        createdAt: '',
        expiresAt: '',
        sendCount: 1,
        canManage: true,
      }),
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email address'), ' ada@example.com ');
    await user.selectOptions(screen.getByLabelText('Role'), 'ADMIN');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const post = calls.find((c) => method(c) === 'POST' && c.url.endsWith('/invitations'))!;
    expect(body(post)).toEqual({ email: 'ada@example.com', role: 'ADMIN' });
    expect(await screen.findByText('Invitation sent')).toBeInTheDocument();
  });
});
