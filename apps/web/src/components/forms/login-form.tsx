'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { loginSchema, type LoginInput } from '@syncspace/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { FullPageSpinner } from '@/components/ui/spinner';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useAuth } from '@/lib/auth/auth-context';
import { heldEdits } from '@/lib/local/held-edits';
import { rememberPendingEmail } from '@/lib/pending-email';
import { safeNextPath } from '@/lib/safe-redirect';

const NOTICES: Record<string, string> = {
  reset: 'Your password has been changed. Sign in with your new password.',
  verified: 'Your email is verified. You can sign in now.',
  'signed-out': 'You have been signed out.',
  expired:
    'Your session has ended. Please sign in again. Any changes that had not synced are kept for your account and sync after you sign in.',
  switched:
    'Another account signed in in this browser, so this tab was signed out. Any changes that had not synced are kept for the account that made them.',
};

export function LoginForm() {
  const { status, login } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNextPath(params.get('next'));
  const notice = NOTICES[params.get('notice') ?? ''];
  const heldInTab = useSyncExternalStore(heldEdits.subscribe, heldEdits.any, () => false);
  const [formError, setFormError] = useState<string | null>(null);
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null);
  const [resent, setResent] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: '', password: '', rememberMe: false },
  });

  useEffect(() => {
    if (status === 'authenticated') router.replace(next);
  }, [status, next, router]);

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    setUnverifiedEmail(null);
    try {
      await login(values);
      router.replace(next);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED') {
        setUnverifiedEmail(values.email);
        setResent(false);
      } else {
        setFormError(errorMessage(err));
      }
    }
  });

  const resend = async () => {
    if (!unverifiedEmail) return;
    try {
      await api('/api/v1/auth/resend-verification', {
        body: { email: unverifiedEmail },
        auth: false,
      });
      rememberPendingEmail(unverifiedEmail);
      setResent(true);
    } catch (err) {
      setFormError(errorMessage(err));
    }
  };

  if (status === 'loading' || status === 'authenticated')
    return <FullPageSpinner label="Checking your session" />;

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-5">
      {notice && !formError && <Alert tone="success">{notice}</Alert>}
      {heldInTab && (
        <Alert tone="error" title="Keep this tab open">
          Some changes could not be stored on this device and exist only in this tab. Sign in here
          with the account that made them to save them.
        </Alert>
      )}
      {formError && <Alert tone="error">{formError}</Alert>}
      {unverifiedEmail && (
        <Alert tone="info" title="Verify your email to continue">
          {resent ? (
            <p>We&apos;ve sent a new verification link. Check your inbox.</p>
          ) : (
            <p>
              Check your inbox for the verification link.{' '}
              <Button variant="link" onClick={resend}>
                Send a new link
              </Button>
            </p>
          )}
        </Alert>
      )}
      <Field label="Email" error={errors.email?.message}>
        <Input
          type="email"
          autoComplete="email"
          inputMode="email"
          autoFocus
          {...register('email')}
        />
      </Field>
      <Field
        label="Password"
        error={errors.password?.message}
        aside={
          <Link
            href="/forgot-password"
            className="text-xs font-medium text-primary hover:underline"
          >
            Forgot password?
          </Link>
        }
      >
        <PasswordInput autoComplete="current-password" {...register('password')} />
      </Field>
      <Checkbox label="Keep me signed in for 30 days" {...register('rememberMe')} />
      <Button type="submit" className="w-full" loading={isSubmitting}>
        Sign in
      </Button>
    </form>
  );
}
