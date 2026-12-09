'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { registerSchema, type RegisterInput } from '@syncspace/shared';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { PasswordStrength } from '@/components/ui/password-strength';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useAuth } from '@/lib/auth/auth-context';
import { applyServerErrors } from '@/lib/forms';
import { rememberPendingEmail } from '@/lib/pending-email';

const FIELDS = ['fullName', 'username', 'email', 'password', 'acceptTerms'] as const;

export function RegisterForm() {
  const { status } = useAuth();
  const router = useRouter();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    watch,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<RegisterInput>({
    resolver: zodResolver(registerSchema),
    defaultValues: {
      fullName: '',
      username: '',
      email: '',
      password: '',
      acceptTerms: false as unknown as true,
    },
  });

  useEffect(() => {
    if (status === 'authenticated') router.replace('/app');
  }, [status, router]);

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await api('/api/v1/auth/register', { body: values, auth: false });
      rememberPendingEmail(values.email);
      router.push('/check-email');
    } catch (err) {
      if (!applyServerErrors(err, setError, FIELDS)) setFormError(errorMessage(err));
    }
  });

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-5">
      {formError && <Alert tone="error">{formError}</Alert>}
      <Field label="Full name" error={errors.fullName?.message}>
        <Input autoComplete="name" autoFocus {...register('fullName')} />
      </Field>
      <Field
        label="Username"
        error={errors.username?.message}
        hint="Letters, numbers and underscores. Others can see it."
      >
        <Input
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          {...register('username')}
        />
      </Field>
      <Field label="Email" error={errors.email?.message}>
        <Input type="email" autoComplete="email" inputMode="email" {...register('email')} />
      </Field>
      <Field
        label="Password"
        error={errors.password?.message}
        hint={<PasswordStrength password={watch('password')} />}
      >
        <PasswordInput autoComplete="new-password" {...register('password')} />
      </Field>
      <div className="space-y-1.5">
        <Checkbox
          label={<>I agree to the Terms of Service and Privacy Policy</>}
          aria-invalid={errors.acceptTerms ? true : undefined}
          aria-describedby={errors.acceptTerms ? 'accept-terms-error' : undefined}
          {...register('acceptTerms')}
        />
        {errors.acceptTerms && (
          <p id="accept-terms-error" className="text-xs font-medium text-danger">
            {errors.acceptTerms.message}
          </p>
        )}
      </div>
      <Button type="submit" className="w-full" loading={isSubmitting}>
        Create account
      </Button>
    </form>
  );
}
