'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { changePasswordSchema, type ChangePasswordInput } from '@syncspace/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { PasswordInput } from '@/components/ui/password-input';
import { PasswordStrength } from '@/components/ui/password-strength';
import { ServerButton } from '@/components/ui/server-action';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { setAccessToken } from '@/lib/auth/token-store';
import { applyServerErrors } from '@/lib/forms';
import { Section } from './section';

interface Response {
  accessToken: string;
  expiresAt: string;
  sessionsRevoked: number;
}

export function ChangePassword({ onChanged }: { onChanged?: () => void }) {
  const [banner, setBanner] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const {
    register,
    handleSubmit,
    watch,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<ChangePasswordInput>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: '', newPassword: '', confirmPassword: '' },
  });

  const onSubmit = handleSubmit(async ({ currentPassword, newPassword }) => {
    setBanner(null);
    try {
      const res = await api<Response>('/api/v1/me/password', {
        body: { currentPassword, newPassword },
      });
      setAccessToken(res.accessToken, res.expiresAt); // old access tokens stopped working
      reset();
      const others = res.sessionsRevoked;
      setBanner({
        tone: 'success',
        text: `Password changed.${others > 0 ? ` Signed out ${others} other session${others === 1 ? '' : 's'}.` : ''}`,
      });
      onChanged?.();
    } catch (err) {
      if (
        !applyServerErrors(err, setError, ['currentPassword', 'newPassword'], {
          password: 'newPassword',
        })
      ) {
        setBanner({ tone: 'error', text: errorMessage(err) });
      }
    }
  });

  return (
    <Section title="Password" description="Changing your password signs you out everywhere else.">
      <form noValidate onSubmit={onSubmit} className="max-w-lg space-y-5">
        {banner && <Alert tone={banner.tone}>{banner.text}</Alert>}
        <Field label="Current password" error={errors.currentPassword?.message}>
          <PasswordInput autoComplete="current-password" {...register('currentPassword')} />
        </Field>
        <Field
          label="New password"
          error={errors.newPassword?.message}
          hint={<PasswordStrength password={watch('newPassword')} />}
        >
          <PasswordInput autoComplete="new-password" {...register('newPassword')} />
        </Field>
        <Field label="Confirm new password" error={errors.confirmPassword?.message}>
          <PasswordInput autoComplete="new-password" {...register('confirmPassword')} />
        </Field>
        <ServerButton type="submit" loading={isSubmitting}>
          Update password
        </ServerButton>
      </form>
    </Section>
  );
}
