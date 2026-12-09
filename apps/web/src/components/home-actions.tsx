'use client';

import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { useAuth } from '@/lib/auth/auth-context';

export function HomeActions() {
  const { status } = useAuth();
  return (
    <div className="mt-8 flex min-h-11 flex-wrap justify-center gap-3">
      {status === 'authenticated' ? (
        <Link href="/app" className={buttonVariants({ size: 'lg' })}>
          Open SyncSpace
        </Link>
      ) : (
        <>
          <Link href="/register" className={buttonVariants({ size: 'lg' })}>
            Get started
          </Link>
          <Link href="/login" className={buttonVariants({ size: 'lg', variant: 'secondary' })}>
            Sign in
          </Link>
        </>
      )}
    </div>
  );
}
