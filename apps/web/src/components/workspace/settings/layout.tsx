'use client';

import { AlertTriangle, Settings2, Shield, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { PageHeader } from '@/components/ui/page-header';
import { cn } from '@/lib/cn';
import { useCurrentWorkspace } from '../workspace-gate';

export function WorkspaceSettingsLayout({ children }: { children: ReactNode }) {
  const ws = useCurrentWorkspace();
  const pathname = usePathname();
  const base = `/w/${ws.slug}/settings`;
  const tabs = [
    { href: base, label: 'General', icon: Settings2 },
    { href: `${base}/members`, label: 'Members', icon: Users },
    { href: `${base}/security`, label: 'Security', icon: Shield },
    { href: `${base}/danger`, label: 'Danger zone', icon: AlertTriangle },
  ];
  return (
    <div>
      <PageHeader title="Settings" description={`Manage ${ws.name}.`} />
      <div className="grid gap-6 md:grid-cols-[11rem_1fr] md:gap-10">
        <nav
          aria-label="Workspace settings"
          className="-mx-1 flex gap-1 overflow-x-auto px-1 md:mx-0 md:flex-col md:px-0"
        >
          {tabs.map(({ href, label, icon: Icon }) => {
            const active = pathname === href;
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'bg-muted text-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-6">{children}</div>
      </div>
    </div>
  );
}

export function SettingsCard({
  title,
  description,
  children,
  footer,
  tone,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  tone?: 'danger';
}) {
  return (
    <section
      className={cn(
        'overflow-hidden rounded-xl border bg-surface shadow-xs',
        tone === 'danger' ? 'border-danger/40' : 'border-border',
      )}
    >
      <div className="p-5 sm:p-6">
        <h2 className={cn('text-base font-semibold', tone === 'danger' && 'text-danger')}>
          {title}
        </h2>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        {children && <div className="mt-5">{children}</div>}
      </div>
      {footer && (
        <div className="flex flex-col-reverse gap-2 border-t border-border bg-muted/30 px-5 py-3 sm:flex-row sm:items-center sm:justify-end sm:px-6">
          {footer}
        </div>
      )}
    </section>
  );
}
