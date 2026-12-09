import type { ReactNode } from 'react';
import { AppShell } from '@/components/app/app-shell';
import { SettingsNav } from '@/components/settings/settings-nav';

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <AppShell>
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <div className="mt-6 grid gap-6 md:grid-cols-[200px_1fr] md:gap-10">
        <SettingsNav />
        <div className="min-w-0 space-y-8">{children}</div>
      </div>
    </AppShell>
  );
}
