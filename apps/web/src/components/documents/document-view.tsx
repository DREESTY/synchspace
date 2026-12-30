'use client';

import { FilePlus, SearchX, Share2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { AttachmentsPanel } from '@/components/attachments/attachments-panel';
import { AttachmentsProvider } from '@/components/attachments/attachments-context';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { ServerButton } from '@/components/ui/server-action';
import { useCurrentWorkspace } from '@/components/workspace/workspace-gate';
import { ApiError } from '@/lib/api/errors';
import { documentErrorMessage } from '@/lib/documents/errors';
import { docKeys, useChildren, useDocument, useRecordVisit } from '@/lib/documents/hooks';
import { canEdit } from '@/lib/documents/tree';
import { requestRevalidation } from '@/lib/local/use-revalidation';
import { getConnectivity } from '@/lib/net/connectivity';
import { formatDateTime } from '@/lib/workspaces/model';
import { DocIcon, PrivateMark, untitled } from './doc-icon';
import { pageHref, useCreatePage } from './page-dialogs';
import { PageMenu } from './page-menu';
import { PageTitle } from './page-title';
import { ACCESS_LABEL, ShareDialog } from './share-dialog';

// The editor (TipTap, Yjs, the provider) loads only on pages, keeping other routes light.
const DocumentEditor = dynamic(() => import('@/components/editor/document-editor'), {
  ssr: false,
  loading: () => (
    <div className="space-y-3 py-2" aria-hidden="true">
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-9/12" />
    </div>
  ),
});

/**
 * One page: its title (REST), its body (the collaborative editor, through the collab server only),
 * its place and access, sub-pages and the actions on it.
 */
export function DocumentView({ documentId }: { documentId: string }) {
  const ws = useCurrentWorkspace();
  const router = useRouter();
  const doc = useDocument(ws.id, documentId);
  const children = useChildren(ws.id, documentId, !!doc.data?.hasChildren);
  const visit = useRecordVisit(ws.id);
  const create = useCreatePage(ws);
  const [sharing, setSharing] = useState(false);
  const qc = useQueryClient();
  // The collaboration server closed this page for us (access withdrawn). The editor then shows
  // why, and how many changes couldn't be saved. What the tree shows is out of date too, so it
  // is refreshed; this page's own refetch now fails (404), and that must not replace the
  // explanation with a generic "not available" (it did, within one round trip). Remembered per
  // page: another page starts afresh.
  const [lostId, setLostId] = useState<string>();
  // Any change of page (in this same view, a client-side route change) forgets it, coming back
  // included: that page is then judged afresh (its load, its new collaboration session).
  const [shownId, setShownId] = useState(documentId);
  if (shownId !== documentId) {
    setShownId(documentId);
    setLostId(undefined);
  }
  const lost = lostId === documentId;
  const onLostAccess = useCallback(() => {
    setLostId(documentId);
    void qc.invalidateQueries({ queryKey: docKeys.all(ws.id) });
  }, [qc, ws.id, documentId]);

  // Gone, says the server: this device's copy goes too, and what the cache still holds of it once
  // it is off screen.
  const gone = doc.error instanceof ApiError && doc.error.status === 404;
  useEffect(() => {
    if (!gone) return;
    requestRevalidation();
    return () =>
      queueMicrotask(() =>
        qc.removeQueries({ queryKey: docKeys.detail(ws.id, documentId), type: 'inactive' }),
      );
  }, [gone, qc, ws.id, documentId]);

  const loaded = doc.data?.id;
  useEffect(() => {
    if (loaded && getConnectivity() === 'online') visit.mutate(loaded);
    // Once per page opened.
  }, [loaded]);

  if (doc.isPending)
    return (
      <LoadingRegion label="Loading page">
        <div className="space-y-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-40" />
        </div>
      </LoadingRegion>
    );

  // (After a lost access the last data stays: React Query keeps it when a refetch fails.)
  // Only an answer about this page takes it away. Failing to reach the server says nothing about
  // it, and must not close the editor with changes in it (Phase 6 M3).
  const refused =
    doc.error instanceof ApiError && doc.error.status >= 400 && doc.error.status < 500;
  if (!doc.data || (refused && !lost)) {
    const notFound = doc.error instanceof ApiError && doc.error.status === 404;
    return (
      <EmptyState
        icon={SearchX}
        title={notFound ? 'Page not available' : "Couldn't load the page"}
        className="mt-8"
        action={
          <Link
            href={`/w/${ws.slug}/documents`}
            className={buttonVariants({ variant: 'secondary', size: 'sm' })}
          >
            Back to pages
          </Link>
        }
      >
        {documentErrorMessage(doc.error)}
      </EmptyState>
    );
  }

  const d = doc.data;
  const title = untitled(d.title);
  // Nothing on a page we lost may still act on it: the editor keeps its place (and its state).
  const editable = canEdit(d.access) && !lost;
  const kids = children.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <article className="mx-auto w-full max-w-3xl">
      <header className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight sm:text-3xl">
            <DocIcon emoji={d.iconEmoji} className="text-2xl sm:text-3xl" />
            {editable ? <PageTitle ws={ws} page={d} /> : <span className="truncate">{title}</span>}
          </h1>
          <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Badge tone={d.visibility === 'PRIVATE' ? 'warning' : 'neutral'}>
              {d.visibility === 'PRIVATE' ? (
                <>
                  <PrivateMark /> Private
                </>
              ) : (
                'Workspace'
              )}
            </Badge>
            {d.template && <Badge tone="primary">Template</Badge>}
            <Badge tone="primary">{ACCESS_LABEL[d.access]}</Badge>
            <span>Updated {formatDateTime(d.updatedAt)}</span>
          </p>
        </div>
        {!lost && (
          <div className="flex shrink-0 items-center gap-2">
            <ServerButton variant="secondary" size="sm" onClick={() => setSharing(true)}>
              <Share2 aria-hidden="true" /> Share
            </ServerButton>
            <PageMenu
              ws={ws}
              page={d}
              template={d.template}
              triggerClassName="size-8 border border-border"
              onTrashed={() =>
                router.push(`/w/${ws.slug}/documents${d.template ? '/templates' : ''}`)
              }
            />
          </div>
        )}
      </header>

      <AttachmentsProvider workspaceId={ws.id} documentId={d.id} canEdit={editable}>
        <DocumentEditor
          ws={ws}
          documentId={d.id}
          access={d.access}
          title={d.title}
          onLostAccess={onLostAccess}
        />
        {!lost && <AttachmentsPanel />}
      </AttachmentsProvider>

      {!d.template && !lost && (
        <section className="mt-8 border-t border-border pt-6" aria-labelledby="subpages">
          <div className="mb-3 flex items-center justify-between">
            <h2 id="subpages" className="text-sm font-medium text-muted-foreground">
              Sub-pages
            </h2>
            {canEdit(d.access) && (
              <ServerButton
                variant="ghost"
                size="sm"
                onClick={() => create.create(d.id)}
                loading={create.pending}
              >
                <FilePlus aria-hidden="true" /> Add sub-page
              </ServerButton>
            )}
          </div>
          {kids.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {d.hasChildren ? 'Loading…' : 'No sub-pages.'}
            </p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {kids.map((k) => (
                <li key={k.id}>
                  <Link
                    href={pageHref(ws, k.id)}
                    className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-muted"
                  >
                    <DocIcon emoji={k.iconEmoji} />
                    <span className="min-w-0 flex-1 truncate">{untitled(k.title)}</span>
                    {k.visibility === 'PRIVATE' && <PrivateMark />}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {sharing && !lost && (
        <ShareDialog ws={ws} documentId={d.id} title={title} open onOpenChange={setSharing} />
      )}
    </article>
  );
}
