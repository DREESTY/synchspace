'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { resetPasswordSchema, type ResetPasswordInput } from '@syncspace/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { PasswordInput } from '@/components/ui/password-input';
import { PasswordStrength } from '@/components/ui/password-strength';
import { FullPageSpinner } from '@/components/ui/spinner';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { clearAccessToken } from '@/lib/auth/token-store';
import { useFragmentToken } from '@/lib/auth/use-fragment-token';
import { broadcast } from '@/lib/auth/session';
import { applyServerErrors } from '@/lib/forms';

export function ResetPasswordForm() {
  const token = useFragmentToken();
  const router = useRouter();
  const [error, setError] = useState<{ text: string; invalidLink: boolean } | null>(null);
  const {
    register,
    handleSubmit,
    watch,
    setError: setFieldError,
    formState: { errors, isSubmitting },
  } = useForm<ResetPasswordInput>({
    resolver: zodResolver(resetPasswordSchema),
    defaultValues: { newPassword: '', confirmPassword: '' },
  });

  if (token === undefined) return <FullPageSpinner />;
  if (!token) return <InvalidLink text="This reset link is incomplete." />;
  if (error?.invalidLink) return <InvalidLink text={error.text} />;

  const onSubmit = handleSubmit(async ({ newPassword }) => {
    setError(null);
    try {
      await api('/api/v1/auth/reset-password', { body: { token, newPassword }, auth: false });
      clearAccessToken(); // every session was revoked server-side
      broadcast({ type: 'logout' });
      router.replace('/login?notice=reset');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'INVALID_TOKEN') {
        setError({
          text: 'This reset link is invalid, expired or has already been used.',
          invalidLink: true,
        });
      } else if (
        !applyServerErrors(err, setFieldError, ['newPassword'], { password: 'newPassword' })
      ) {
        setError({ text: errorMessage(err), invalidLink: false });
      }
    }
  });

  return (
    <form noValidate onSubmit={onSubmit} className="space-y-5">
      {error && <Alert tone="error">{error.text}</Alert>}
      <Field
        label="New password"
        error={errors.newPassword?.message}
        hint={<PasswordStrength password={watch('newPassword')} />}
      >
        <PasswordInput autoComplete="new-password" autoFocus {...register('newPassword')} />
      </Field>
      <Field label="Confirm new password" error={errors.confirmPassword?.message}>
        <PasswordInput autoComplete="new-password" {...register('confirmPassword')} />
      </Field>
      <p className="text-xs text-muted-foreground">You&apos;ll be signed out of all devices.</p>
      <Button type="submit" className="w-full" loading={isSubmitting}>
        Set new password
      </Button>
    </form>
  );
}

function InvalidLink({ text }: { text: string }) {
  return (
    <div className="space-y-5">
      <Alert tone="error">{text}</Alert>
      <Link
        href="/forgot-password"
        className="block text-center text-sm font-medium text-primary hover:underline"
      >
        Request a new reset link
      </Link>
    </div>
  );
}
