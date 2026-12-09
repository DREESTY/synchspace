import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, mockFetch, problem } from '@/test/fetch-mock';
import { renderWithAuth, router } from '@/test/render';
import { RegisterForm } from './register-form';

async function fill(user: ReturnType<typeof userEvent.setup>, password = 'violet tractor glimmer') {
  await user.type(screen.getByLabelText('Full name'), 'Ada Lovelace');
  await user.type(screen.getByLabelText('Username'), 'ada_l');
  await user.type(screen.getByLabelText('Email'), 'ada@example.com');
  await user.type(screen.getByLabelText('Password'), password);
  await user.click(screen.getByLabelText(/I agree/));
}

describe('RegisterForm', () => {
  beforeEach(() => router.push.mockReset());

  it('shows every client-side problem and requires the terms', async () => {
    const calls = mockFetch(() => json(202, {}));
    renderWithAuth(<RegisterForm />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Username'), 'a b');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(screen.getByLabelText('Full name')).toHaveAccessibleDescription('Enter your name');
    expect(screen.getByLabelText('Username')).toHaveAccessibleDescription(
      '3–30 letters, numbers or underscores',
    );
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(/at least 12 characters/);
    expect(screen.getByText('You must accept the terms to continue')).toBeInTheDocument();
    expect(calls.filter((c) => c.url.includes('/register'))).toHaveLength(0);
  });

  it('submits and moves to the check-email page without putting the email in the URL', async () => {
    const calls = mockFetch(() => json(202, { message: 'ok' }));
    renderWithAuth(<RegisterForm />);
    const user = userEvent.setup();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/check-email'));
    expect(sessionStorage.getItem('syncspace:pending-email')).toBe('ada@example.com');
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/register'))!.init.body as string);
    expect(body).toMatchObject({ username: 'ada_l', acceptTerms: true });
  });

  it('maps server field errors onto the right inputs', async () => {
    mockFetch(() =>
      problem(422, 'WEAK_PASSWORD', 'weak', {
        errors: [{ field: 'password', message: 'PASSWORD_TOO_COMMON' }],
      }),
    );
    renderWithAuth(<RegisterForm />);
    const user = userEvent.setup();
    await fill(user, 'password12345');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const pw = await screen.findByLabelText('Password');
    await waitFor(() => expect(pw).toHaveAccessibleDescription(/too common/));
    expect(pw).toHaveFocus();
  });

  it('reports a taken username on the username field', async () => {
    mockFetch(() =>
      problem(409, 'USERNAME_TAKEN', 'taken', {
        errors: [{ field: 'username', message: 'USERNAME_TAKEN' }],
      }),
    );
    renderWithAuth(<RegisterForm />);
    const user = userEvent.setup();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Username')).toHaveAccessibleDescription(
        'That username is already taken',
      ),
    );
  });
});
