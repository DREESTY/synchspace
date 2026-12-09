import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockFetch, problem } from '@/test/fetch-mock';
import { renderWithAuth, router } from '@/test/render';
import { ResetPasswordForm } from './reset-password-form';

const TOKEN = 'Tk_' + 'a'.repeat(40);

describe('ResetPasswordForm', () => {
  beforeEach(() => router.replace.mockReset());
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('explains a link without a token', async () => {
    window.history.replaceState(null, '', '/reset-password');
    mockFetch(() => new Response(null, { status: 204 }));
    renderWithAuth(<ResetPasswordForm />);
    expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
    expect(screen.getByRole('link', { name: 'Request a new reset link' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });

  it('removes the token from the URL, resets and sends the user to sign in', async () => {
    window.history.replaceState(null, '', `/reset-password#token=${TOKEN}`);
    const calls = mockFetch(() => new Response(null, { status: 204 }));
    renderWithAuth(<ResetPasswordForm />);
    const user = userEvent.setup();
    const pw = await screen.findByLabelText('New password');
    expect(window.location.hash).toBe('');
    await user.type(pw, 'amber lantern orchard');
    await user.type(screen.getByLabelText('Confirm new password'), 'amber lantern orchard');
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?notice=reset'));
    const body = JSON.parse(
      calls.find((c) => c.url.endsWith('/reset-password'))!.init.body as string,
    );
    expect(body).toEqual({ token: TOKEN, newPassword: 'amber lantern orchard' });
  });

  it('catches mismatched confirmation locally', async () => {
    window.history.replaceState(null, '', `/reset-password#token=${TOKEN}`);
    const calls = mockFetch(() => new Response(null, { status: 204 }));
    renderWithAuth(<ResetPasswordForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('New password'), 'amber lantern orchard');
    await user.type(screen.getByLabelText('Confirm new password'), 'amber lantern orchid');
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(screen.getByLabelText('Confirm new password')).toHaveAccessibleDescription(
      'Passwords do not match',
    );
    expect(calls.filter((c) => c.url.endsWith('/reset-password'))).toHaveLength(0);
  });

  it('maps a weak-password response to the new-password field and an expired link to a recovery path', async () => {
    window.history.replaceState(null, '', `/reset-password#token=${TOKEN}`);
    let n = 0;
    mockFetch(() =>
      n++ === 0
        ? problem(422, 'WEAK_PASSWORD', 'weak', {
            errors: [{ field: 'password', message: 'PASSWORD_CONTAINS_PERSONAL_INFO' }],
          })
        : problem(400, 'INVALID_TOKEN'),
    );
    renderWithAuth(<ResetPasswordForm />);
    const user = userEvent.setup();
    const pw = await screen.findByLabelText('New password');
    await user.type(pw, 'ada lovelace rocks');
    await user.type(screen.getByLabelText('Confirm new password'), 'ada lovelace rocks');
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    await waitFor(() => expect(pw).toHaveAccessibleDescription(/Don't include your name/));

    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'invalid, expired or has already been used',
    );
    expect(screen.getByRole('link', { name: 'Request a new reset link' })).toBeInTheDocument();
  });
});
