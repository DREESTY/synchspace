'use client';

import { MailCheck } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { readPendingEmail } from '@/lib/pending-email';

const COOLDOWN_S = 60;

export function CheckEmail() {
  const [email, setEmail] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => setEmail(readPendingEmail()), []);
  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const resend = async () => {
    if (!email) return;
    setSending(true);
    setMessage(null);
    try {
      await api('/api/v1/auth/resend-verification', { body: { email }, auth: false });
      setMessage({ tone: 'success', text: 'A new link is on its way.' });
      setCooldown(COOLDOWN_S);
    } catch (err) {
      setMessage({ tone: 'error', text: errorMessage(err) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-5 text-sm">
      <div className="flex justify-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary">
          <MailCheck className="size-6" aria-hidden="true" />
        </span>
      </div>
      <p className="text-center text-muted-foreground">
        {email ? (
          <>
            If <span className="font-medium text-foreground break-all">{email}</span> can be used, a
            verification link is on its way.
          </>
        ) : (
          'If the address can be used, a verification link is on its way.'
        )}{' '}
        It expires in 24 hours.
      </p>
      {message && <Alert tone={message.tone}>{message.text}</Alert>}
      {email && (
        <Button
          variant="secondary"
          className="w-full"
          onClick={resend}
          loading={sending}
          disabled={cooldown > 0}
        >
          {cooldown > 0 ? `Resend available in ${cooldown}s` : 'Resend verification email'}
        </Button>
      )}
      <p className="text-center text-muted-foreground">
        Already verified?{' '}
        <Link href="/login" className="font-medium text-primary hover:underline">
          Sign in
        </Link>
      </p>
    </div>
  );
}
