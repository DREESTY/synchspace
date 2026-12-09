import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { json, mockFetch, problem } from '@/test/fetch-mock';
import { nav, renderWithAuth, router } from '@/test/render';
import { LoginForm } from './login-form';

const ok = {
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

describe('LoginForm', () => {
  beforeEach(() => {
    router.replace.mockReset();
    nav.params = new URLSearchParams();
  });

  it('validates accessibly before calling the API', async () => {
    const calls = mockFetch(() => json(200, ok));
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));

    const email = screen.getByLabelText('Email');
    expect(email).toHaveAttribute('aria-invalid', 'true');
    expect(email).toHaveAccessibleDescription('Enter your email address');
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription('Enter your password');
    expect(email).toHaveFocus();
    expect(calls).toHaveLength(0);
  });

  it('signs in and follows a safe next path', async () => {
    nav.params = new URLSearchParams('next=/settings/security');
    const calls = mockFetch(() => json(200, ok));
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'violet tractor glimmer');
    await user.click(screen.getByLabelText('Keep me signed in for 30 days'));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/settings/security'));
    const login = calls.find((c) => c.url === '/api/v1/auth/login')!;
    expect(JSON.parse(login.init.body as string)).toEqual({
      email: 'ada@example.com',
      password: 'violet tractor glimmer',
      rememberMe: true,
    });
  });

  it('ignores an off-site next parameter', async () => {
    nav.params = new URLSearchParams('next=//evil.example/phish');
    mockFetch(() => json(200, ok));
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/app'));
  });

  it('announces wrong credentials and rate limits', async () => {
    let n = 0;
    mockFetch(() =>
      n++ === 0
        ? problem(401, 'INVALID_CREDENTIALS', 'Incorrect email or password.')
        : problem(429, 'RATE_LIMITED', 'x', {}, { 'Retry-After': '600' }),
    );
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect email or password.');

    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please wait 10 minutes');
  });

  it('offers a new verification link for unverified accounts', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/login') ? problem(403, 'EMAIL_NOT_VERIFIED') : json(202, { message: 'ok' }),
    );
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'violet tractor glimmer');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Send a new link' }));
    expect(await screen.findByText(/sent a new verification link/)).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/api/v1/auth/resend-verification')).toBe(true);
  });

  it('password visibility toggle is labelled and keeps the value', async () => {
    mockFetch(() => json(200, ok));
    renderWithAuth(<LoginForm />);
    const user = userEvent.setup();
    const pw = await screen.findByLabelText('Password');
    await user.type(pw, 'secret value');
    expect(pw).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(pw).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(pw).toHaveValue('secret value');
  });
});
