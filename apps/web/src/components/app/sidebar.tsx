'use client';

import {
  FileText,
  History,
  LayoutDashboard,
  Mail,
  Settings,
  Shield,
  Trash2,
  User,
  Users,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { PageTree } from '@/components/documents/page-tree';
import type { WorkspaceDetail } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { can } from '@/lib/workspaces/model';
import { UserMenu } from './user-menu';
import { WorkspaceSwitcher } from './workspace-switcher';

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Also active for nested paths. */
  prefix?: boolean;
  badge?: string;
}

/** Navigation for one workspace; items the role can't use are left out (the API still checks). */
export function workspaceNav(ws: WorkspaceDetail): NavItem[] {
  const base = `/w/${ws.slug}`;
  return [
    { href: base, label: 'Overview', icon: LayoutDashboard },
    { href: `${base}/documents`, label: 'Pages', icon: FileText, prefix: true },
    { href: `${base}/members`, label: 'Members', icon: Users },
    ...(can(ws, 'MANAGE_INVITATIONS')
      ? [{ href: `${base}/invitations`, label: 'Invitations', icon: Mail }]
      : []),
    ...(can(ws, 'VIEW_AUDIT_LOG')
      ? [{ href: `${base}/activity`, label: 'Activity', icon: History }]
      : []),
    { href: `${base}/settings`, label: 'Settings', icon: Settings, prefix: true },
  ];
}

const ACCOUNT_NAV: NavItem[] = [
  { href: '/settings/profile', label: 'Profile', icon: User },
  { href: '/settings/security', label: 'Security', icon: Shield },
  { href: '/app/deleted', label: 'Deleted workspaces', icon: Trash2 },
];

function NavLink({ item, pathname }: { item: NavItem; pathname: string }) {
  const active = item.prefix ? pathname.startsWith(item.href) : pathname === item.href;
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group flex h-8 items-center gap-2.5 rounded-md px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        active
          ? 'bg-surface font-medium text-foreground shadow-xs ring-1 ring-border'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <Icon
        className={cn(
          'size-4 shrink-0',
          active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
        )}
        aria-hidden="true"
      />
      <span className="flex-1 truncate">{item.label}</span>
      {item.badge && (
        <span className="rounded px-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground ring-1 ring-border">
          {item.badge}
        </span>
      )}
    </Link>
  );
}

export function SidebarContent({
  workspace,
  slug,
}: {
  workspace?: WorkspaceDetail | undefined;
  slug?: string | undefined;
}) {
  const pathname = usePathname();
  return (
    <div className="flex h-full flex-col gap-4 p-3">
      <WorkspaceSwitcher currentSlug={slug} />
      <nav aria-label="Main" className="flex flex-1 flex-col gap-5 overflow-y-auto">
        {workspace && (
          <div className="space-y-0.5">
            {workspaceNav(workspace).map((item) => (
              <NavLink key={item.href} item={item} pathname={pathname} />
            ))}
          </div>
        )}
        {workspace && <PageTree ws={workspace} />}
        <div className="space-y-0.5">
          <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">Account</p>
          {ACCOUNT_NAV.map((item) => (
            <NavLink key={item.href} item={item} pathname={pathname} />
          ))}
        </div>
      </nav>
      <div className="border-t border-border pt-3">
        <UserMenu />
      </div>
    </div>
  );
}
