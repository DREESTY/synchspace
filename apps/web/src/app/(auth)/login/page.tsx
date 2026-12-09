import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { AuthShell } from '@/components/auth/auth-shell';
import { LoginForm } from '@/components/forms/login-form';
import { FullPageSpinner } from '@/components/ui/spinner';

export const metadata: Metadata = { title: 'Sign in' };

export default function LoginPage() {
  return (
    <AuthShell
      title="Sign in to SyncSpace"
      description="Welcome back. Enter your details to continue."
      footer={
        <>
          New to SyncSpace?{' '}
          <Link href="/register" className="font-medium text-primary hover:underline">
            Create an account
          </Link>
        </>
      }
    >
      <Suspense fallback={<FullPageSpinner />}>
        <LoginForm />
      </Suspense>
    </AuthShell>
  );
}
