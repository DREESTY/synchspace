'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { emailOnlySchema, type EmailOnlyInput } from '@syncspace/shared';
import { CheckCircle2, XCircle } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { FullPageSpinner } from '@/components/ui/spinner';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useAuth } from '@/lib/auth/auth-context';
import { useFragmentToken } from '@/lib/auth/use-fragment-token';

type State =
  | { kind: 'verifying' }
  | { kind: 'done'; emailChanged: boolean }
  | { kind: 'failed'; message: string; canResend: boolean };

export function VerifyEmail() {
  const token = useFragmentToken();
  const { status } = useAuth();
  const [state, setState] = useState<State>({ kind: 'verifying' });
  const started = useRef(false);

  useEffect(() => {
    if (token === undefined || started.current) return;
    started.current = true; // tokens are single-use: never submit twice
    if (!token) {
      setState({
        kind: 'failed',
        message: 'This verification link is incomplete. Request a new one below.',
        canResend: true,
      });
      return;
    }
    api<{ emailChanged: boolean }>('/api/v1/auth/verify-email', {
      body: { token },
      auth: false,
    }).then(
      (r) => setState({ kind: 'done', emailChanged: r.emailChanged }),
      (err: unknown) =>
        setState({
          kind: 'failed',
          message:
            err instanceof ApiError && err.code === 'INVALID_TOKEN'
              ? 'This link is invalid or has expired.'
              : errorMessage(err),
          canResend: !(err instanceof ApiError && err.code === 'EMAIL_UNAVAILABLE'),
        }),
    );
  }, [token]);

  if (state.kind === 'verifying') return <FullPageSpinner label="Verifying your email" />;

  if (state.kind === 'done') {
    const signedIn = status === 'authenticated';
    return (
      <div className="space-y-5 text-center text-sm">
        <CheckCircle2 className="mx-auto size-12 text-success" aria-hidden="true" />
        <p role="status" className="text-base font-medium">
          {state.emailChanged ? 'Your email address has been updated.' : 'Your email is verified.'}
        </p>
        <Link
          href={signedIn ? '/app' : state.emailChanged ? '/login' : '/login?notice=verified'}
          className={buttonVariants({ className: 'w-full' })}
        >
          {signedIn ? 'Continue to SyncSpace' : 'Sign in'}
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-5 text-sm">
      <div className="flex flex-col items-center gap-3 text-center">
        <XCircle className="size-12 text-danger" aria-hidden="true" />
        <Alert tone="error" className="w-full text-left">
          {state.message}
        </Alert>
      </div>
      {state.canResend && <ResendForm />}
    </div>
  );
}

function ResendForm() {
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<EmailOnlyInput>({
    resolver: zodResolver(emailOnlySchema),
    defaultValues: { email: '' },
  });

  if (sent)
    return (
      <Alert tone="success">If that account still needs verifying, a new link is on its way.</Alert>
    );
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={handleSubmit(async ({ email }) => {
        setError(null);
        try {
          await api('/api/v1/auth/resend-verification', { body: { email }, auth: false });
          setSent(true);
        } catch (err) {
          setError(errorMessage(err));
        }
      })}
    >
      {error && <Alert tone="error">{error}</Alert>}
      <Field label="Email" error={errors.email?.message}>
        <Input type="email" autoComplete="email" {...register('email')} />
      </Field>
      <Button type="submit" variant="secondary" className="w-full" loading={isSubmitting}>
        Send a new verification link
      </Button>
    </form>
  );
}
