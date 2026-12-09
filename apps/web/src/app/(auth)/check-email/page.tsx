import type { Metadata } from 'next';
import { AuthShell } from '@/components/auth/auth-shell';
import { CheckEmail } from '@/components/forms/check-email';

export const metadata: Metadata = { title: 'Check your email' };

export default function CheckEmailPage() {
  return (
    <AuthShell
      title="Check your email"
      description="One more step to finish creating your account."
    >
      <CheckEmail />
    </AuthShell>
  );
}
