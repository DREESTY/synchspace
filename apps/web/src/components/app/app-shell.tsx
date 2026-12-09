'use client';

import type { ReactNode } from 'react';
import { Logo } from '@/components/logo';
import { RequireAuth } from './require-auth';
import { UserMenu } from './user-menu';

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <div className="min-h-screen">
        <header className="sticky top-0 z-10 border-b border-border bg-surface/80 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
            <Logo href="/app" />
            <UserMenu />
          </div>
        </header>
        <main id="main" className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
          {children}
        </main>
      </div>
    </RequireAuth>
  );
}
