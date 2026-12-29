'use client';

import { FilePlus, LayoutTemplate, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Menu, MenuContent, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { PageHeader } from '@/components/ui/page-header';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { ServerButton, ServerMenuItem } from '@/components/ui/server-action';
import { useCurrentWorkspace } from '@/components/workspace/workspace-gate';
import type { WorkspaceTemplate } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { documentErrorMessage } from '@/lib/documents/errors';
import { useTemplates } from '@/lib/documents/hooks';
import { canCreateTopLevel, canDelete, canEdit } from '@/lib/documents/tree';
import { relativeTime } from '@/lib/workspaces/model';
import { DocIcon, PrivateMark, untitled } from './doc-icon';
import { pageHref, RenameDialog, TrashDialog, useCreatePage } from './page-dialogs';

/**
 * Templates (Phase 4 M8): the built-in ones, and the workspace's own that you can read (a private
 * template only by those who can read it). Workspace templates are pages outside the tree: opened
 * and edited like any page, renamed here, deleted with the trash.
 */
export function TemplatesPage() {
  const ws = useCurrentWorkspace();
  const templates = useTemplates(ws.id);
  const create = useCreatePage(ws);
  const canCreate = canCreateTopLevel(ws.role);
  const [using, setUsing] = useState<string | null>(null);
  const use = (key: string, source: { templateKey: string } | { templateId: string }) => {
    setUsing(key);
    create.create(null, source);
  };

  return (
    <div>
      <PageHeader
        title="Templates"
        description="Start new pages from a template. Pages made from a template don't change when the template does."
      />
      {templates.isPending ? (
        <LoadingRegion label="Loading templates">
          <Skeleton className="h-40" />
        </LoadingRegion>
      ) : templates.error ? (
        <Alert tone="error">{documentErrorMessage(templates.error)}</Alert>
      ) : (
        <div className="space-y-8">
          <section aria-labelledby="builtin-templates">
            <h2 id="builtin-templates" className="mb-3 text-sm font-medium text-muted-foreground">
              Built in
            </h2>
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {templates.data.builtIn.map((t) => (
                <li
                  key={t.key}
                  className="flex items-start gap-3 rounded-lg border border-border bg-surface p-4"
                >
                  <LayoutTemplate
                    className="mt-0.5 size-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{t.title}</p>
                    <p className="text-sm text-muted-foreground">{t.description}</p>
                  </div>
                  {canCreate && (
                    <ServerButton
                      size="sm"
                      variant="secondary"
                      aria-label={`Use ${t.title}`}
                      loading={create.pending && using === t.key}
                      disabled={create.pending}
                      onClick={() => use(t.key, { templateKey: t.key })}
                    >
                      Use
                    </ServerButton>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="workspace-templates">
            <h2 id="workspace-templates" className="mb-3 text-sm font-medium text-muted-foreground">
              This workspace
            </h2>
            {templates.data.workspace.length === 0 ? (
              <EmptyState icon={LayoutTemplate} title="No workspace templates yet">
                {canCreate
                  ? 'Open a page, then choose “Save as template” in its menu.'
                  : 'Templates your team saves appear here.'}
              </EmptyState>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
                {templates.data.workspace.map((t) => (
                  <WorkspaceTemplateRow
                    key={t.id}
                    template={t}
                    canUse={canCreate}
                    using={create.pending && using === t.id}
                    disabled={create.pending}
                    onUse={() => use(t.id, { templateId: t.id })}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function WorkspaceTemplateRow({
  template: t,
  canUse,
  using,
  disabled,
  onUse,
}: {
  template: WorkspaceTemplate;
  canUse: boolean;
  using: boolean;
  disabled: boolean;
  onUse: () => void;
}) {
  const ws = useCurrentWorkspace();
  const { user } = useAuth();
  const [dialog, setDialog] = useState<'rename' | 'trash' | null>(null);
  const editable = canEdit(t.access);
  const deletable = canDelete(ws.role, t.ownerId, user?.id);
  const title = untitled(t.title);
  const close = (o: boolean) => !o && setDialog(null);
  return (
    <li className="flex items-center gap-3 px-4 py-3 text-sm">
      <DocIcon emoji={t.iconEmoji} />
      <Link
        href={pageHref(ws, t.id)}
        className="min-w-0 flex-1 truncate font-medium hover:underline"
      >
        {title}
      </Link>
      {t.visibility === 'PRIVATE' ? (
        <Badge tone="warning">
          <PrivateMark /> Private
        </Badge>
      ) : null}
      <span className="hidden text-xs text-muted-foreground sm:block">
        Edited {relativeTime(t.updatedAt)}
      </span>
      {canUse && (
        <ServerButton
          size="sm"
          variant="secondary"
          aria-label={`Use ${title}`}
          loading={using}
          disabled={disabled}
          onClick={onUse}
        >
          <FilePlus aria-hidden="true" /> Use
        </ServerButton>
      )}
      {(editable || deletable) && (
        <Menu>
          <MenuTrigger
            aria-label={`Actions for template ${title}`}
            className="flex size-8 items-center justify-center rounded border border-border text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </MenuTrigger>
          <MenuContent align="end">
            {editable && (
              <ServerMenuItem icon={<Pencil />} onSelect={() => setDialog('rename')}>
                Rename
              </ServerMenuItem>
            )}
            {deletable && (
              <>
                {editable && <MenuSeparator />}
                <ServerMenuItem icon={<Trash2 />} tone="danger" onSelect={() => setDialog('trash')}>
                  Move to trash
                </ServerMenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
      )}
      {dialog === 'rename' && <RenameDialog ws={ws} page={t} open onOpenChange={close} />}
      {dialog === 'trash' && <TrashDialog ws={ws} page={t} open onOpenChange={close} />}
    </li>
  );
}
