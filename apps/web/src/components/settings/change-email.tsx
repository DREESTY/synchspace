'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { changeEmailSchema, type ChangeEmailInput } from '@syncspace/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { ServerButton } from '@/components/ui/server-action';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useAuth } from '@/lib/auth/auth-context';
import { applyServerErrors } from '@/lib/forms';
import { Section } from './section';

export function ChangeEmail() {
  const { user } = useAuth();
  const [banner, setBanner] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<ChangeEmailInput>({
    resolver: zodResolver(changeEmailSchema),
    defaultValues: { newEmail: '', password: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setBanner(null);
    try {
      await api('/api/v1/me/email', { body: values });
      reset();
      setBanner({
        tone: 'success',
        text: `If ${values.newEmail} can be used, we've sent a confirmation link to it. Your email changes once you click it.`,
      });
    } catch (err) {
      if (!applyServerErrors(err, setError, ['newEmail', 'password']))
        setBanner({ tone: 'error', text: errorMessage(err) });
    }
  });

  return (
    <Section
      title="Email address"
      description={
        <>
          You sign in with{' '}
          <span className="break-all font-medium text-foreground">{user?.email}</span>.
        </>
      }
    >
      <form noValidate onSubmit={onSubmit} className="max-w-lg space-y-5">
        {banner && <Alert tone={banner.tone}>{banner.text}</Alert>}
        <Field label="New email" error={errors.newEmail?.message}>
          <Input type="email" autoComplete="email" inputMode="email" {...register('newEmail')} />
        </Field>
        <Field label="Current password" error={errors.password?.message}>
          <PasswordInput autoComplete="current-password" {...register('password')} />
        </Field>
        <ServerButton type="submit" variant="secondary" loading={isSubmitting}>
          Send confirmation link
        </ServerButton>
      </form>
    </Section>
  );
}
