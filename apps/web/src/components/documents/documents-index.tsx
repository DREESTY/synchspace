'use client';

import { Clock, FileText, LayoutTemplate, Lock, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { ServerButton } from '@/components/ui/server-action';
import { useCurrentWorkspace } from '@/components/workspace/workspace-gate';
import type { WorkspaceDetail } from '@/lib/api/types';
import { documentErrorMessage } from '@/lib/documents/errors';
import { useChildren, useRecentDocuments } from '@/lib/documents/hooks';
import { canCreateTopLevel } from '@/lib/documents/tree';
import { relativeTime } from '@/lib/workspaces/model';
import { DocIcon, PrivateMark, untitled } from './doc-icon';
import { pageHref, TemplatePickerDialog, useCreatePage } from './page-dialogs';

/** The workspace's pages: what you opened lately and every top-level page you can see. */
export function DocumentsIndex() {
  const ws = useCurrentWorkspace();
  const create = useCreatePage(ws);
  const recent = useRecentDocuments(ws.id);
  const root = useChildren(ws.id, null);
  const top = root.data?.pages.flatMap((p) => p.items) ?? [];
  const admin = ws.role === 'OWNER' || ws.role === 'ADMIN';
  const [picking, setPicking] = useState(false);

  return (
    <div>
      <PageHeader
        title="Pages"
        description="Pages are shared with the workspace unless they are private."
        actions={
          <>
            <Link
              href={`/w/${ws.slug}/documents/templates`}
              className={buttonVariants({ variant: 'secondary' })}
            >
              <LayoutTemplate aria-hidden="true" /> Templates
            </Link>
            <Link
              href={`/w/${ws.slug}/documents/trash`}
              className={buttonVariants({ variant: 'secondary' })}
            >
              <Trash2 aria-hidden="true" /> Trash
            </Link>
            {admin && (
              <Link
                href={`/w/${ws.slug}/documents/private`}
                className={buttonVariants({ variant: 'secondary' })}
              >
                <Lock aria-hidden="true" /> Private pages
              </Link>
            )}
            {canCreateTopLevel(ws.role) && (
              <>
                <ServerButton variant="secondary" onClick={() => setPicking(true)}>
                  <LayoutTemplate aria-hidden="true" /> From template
                </ServerButton>
                <ServerButton onClick={() => create.create(null)} loading={create.pending}>
                  <Plus aria-hidden="true" /> New page
                </ServerButton>
              </>
            )}
          </>
        }
      />
      {picking && <TemplatePickerDialog ws={ws} parentId={null} open onOpenChange={setPicking} />}

      <div className="space-y-8">
        {(recent.data?.items.length ?? 0) > 0 && (
          <Section title="Recently opened" icon={<Clock className="size-4" aria-hidden="true" />}>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {recent.data!.items.slice(0, 6).map((d) => (
                <li key={d.id}>
                  <Link
                    href={pageHref(ws, d.id)}
                    className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2.5 text-sm hover:bg-muted"
                  >
                    <DocIcon emoji={d.iconEmoji} />
                    <span className="min-w-0 flex-1 truncate font-medium">{untitled(d.title)}</span>
                    {d.visibility === 'PRIVATE' && <PrivateMark />}
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section title="All pages" icon={<FileText className="size-4" aria-hidden="true" />}>
          {root.isPending ? (
            <LoadingRegion label="Loading pages">
              <div className="space-y-2">
                <Skeleton className="h-12" />
                <Skeleton className="h-12" />
              </div>
            </LoadingRegion>
          ) : root.error ? (
            <Alert tone="error">{documentErrorMessage(root.error)}</Alert>
          ) : top.length === 0 ? (
            <EmptyState icon={FileText} title="No pages yet">
              {canCreateTopLevel(ws.role)
                ? 'Create the first page for this workspace.'
                : 'Nothing has been shared with you here yet.'}
            </EmptyState>
          ) : (
            <TopLevelList ws={ws} items={top} />
          )}
          {root.hasNextPage && (
            <Button
              variant="ghost"
              size="sm"
              className="mt-2"
              onClick={() => void root.fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </Section>
      </div>
    </div>
  );
}

function TopLevelList({
  ws,
  items,
}: {
  ws: WorkspaceDetail;
  items: NonNullable<ReturnType<typeof useChildren>['data']>['pages'][number]['items'];
}) {
  return (
    <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
      {items.map((d) => (
        <li key={d.id}>
          <Link
            href={pageHref(ws, d.id)}
            className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-muted"
          >
            <DocIcon emoji={d.iconEmoji} />
            <span className="min-w-0 flex-1 truncate font-medium">{untitled(d.title)}</span>
            {d.visibility === 'PRIVATE' && <PrivateMark />}
            <span className="hidden text-xs text-muted-foreground sm:block">
              Edited {relativeTime(d.updatedAt)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Section({
  title,
  icon,
  children,
}: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <h2 className="mb-3 flex items-center gap-2 text-sm font-medium text-muted-foreground">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}
