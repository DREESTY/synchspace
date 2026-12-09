import type { Metadata } from 'next';
import { AuthShell } from '@/components/auth/auth-shell';
import { VerifyEmail } from '@/components/forms/verify-email';

export const metadata: Metadata = { title: 'Verify email' };

export default function VerifyEmailPage() {
  return (
    <AuthShell title="Email verification">
      <VerifyEmail />
    </AuthShell>
  );
}
