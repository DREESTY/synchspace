import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { router } from '@/test/render';
import { body, method, mockApi, renderApp, workspace } from '@/test/workspace';
import { CreateWorkspaceForm } from './create-workspace-form';

describe('CreateWorkspaceForm', () => {
  beforeEach(() => router.push.mockReset());

  it('derives the address from the name until the user edits it', async () => {
    mockApi(() => undefined);
    const user = userEvent.setup();
    renderApp(<CreateWorkspaceForm />);
    const name = await screen.findByLabelText('Name');
    const slug = screen.getByLabelText('Address');
    await user.type(name, 'Café Team');
    expect(slug).toHaveValue('cafe-team');
    await user.clear(slug);
    await user.type(slug, 'my-team');
    await user.type(name, ' Two');
    expect(slug).toHaveValue('my-team');
  });

  it('validates the address before calling the server', async () => {
    const calls = mockApi(() => undefined);
    const user = userEvent.setup();
    renderApp(<CreateWorkspaceForm />);
    await user.type(await screen.findByLabelText('Name'), 'Team');
    const slug = screen.getByLabelText('Address');
    await user.clear(slug);
    await user.type(slug, 'invite');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    expect(await screen.findByText('This address is reserved')).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/api/v1/workspaces')).toBe(false);
  });

  it('shows a taken address next to the field and keeps the input', async () => {
    mockApi((url, init) =>
      url.pathname === '/api/v1/workspaces' && init.method === 'POST'
        ? problem(409, 'SLUG_TAKEN')
        : undefined,
    );
    const user = userEvent.setup();
    renderApp(<CreateWorkspaceForm />);
    await user.type(await screen.findByLabelText('Name'), 'Acme');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    expect(await screen.findByText('That address is already taken')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Acme');
    expect(screen.getByLabelText('Address')).toHaveFocus();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('creates the workspace, records the switch and opens it', async () => {
    const created = workspace('OWNER', {
      id: 'ws-9',
      name: 'Acme',
      slug: 'acme',
      description: 'Our team',
    });
    const calls = mockApi((url, init) => {
      if (url.pathname === '/api/v1/workspaces' && init.method === 'POST')
        return json(201, created);
      if (url.pathname === '/api/v1/workspaces/ws-9/switch')
        return new Response(null, { status: 204 });
      if (url.pathname === '/api/v1/workspaces') return json(200, { items: [] });
      return undefined;
    });
    const user = userEvent.setup();
    renderApp(<CreateWorkspaceForm />);
    await user.type(await screen.findByLabelText('Name'), 'Acme');
    await user.type(screen.getByLabelText('Description'), 'Our team');
    await user.click(screen.getByRole('button', { name: 'Create workspace' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/w/acme'));
    const post = calls.find((c) => c.url === '/api/v1/workspaces' && method(c) === 'POST')!;
    expect(body(post)).toEqual({
      name: 'Acme',
      slug: 'acme',
      description: 'Our team',
      iconColor: 'INDIGO',
    });
    expect(calls.some((c) => c.url.endsWith('/ws-9/switch'))).toBe(true);
    expect(await screen.findByText('Acme is ready')).toBeInTheDocument();
  });
});
