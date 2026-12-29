'use client';

import { Lock, ShieldAlert, Trash2, UserRoundCog } from 'lucide-react';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { Select } from '@/components/ui/select';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { useCurrentWorkspace } from '@/components/workspace/workspace-gate';
import type { PrivateDocumentItem, WorkspaceDetail } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { documentErrorMessage } from '@/lib/documents/errors';
import { usePrivateDocuments, useTransferOwner } from '@/lib/documents/hooks';
import { formatDate, ROLE_LABEL } from '@/lib/workspaces/model';
import { useMembers } from '@/lib/workspaces/hooks';
import { DocIcon, untitled } from './doc-icon';
import { TrashDialog } from './page-dialogs';

/**
 * Workspace OWNER/ADMIN: every private page's title, owner and dates, never its content (decision
 * C). From here an admin hands a page to someone else or moves it to the trash, typically after its
 * owner left. There is deliberately no link to open the page: the API would refuse it.
 */
export function PrivatePages() {
  const ws = useCurrentWorkspace();
  const admin = ws.role === 'OWNER' || ws.role === 'ADMIN';
  const [formerOnly, setFormerOnly] = useState(false);
  const list = usePrivateDocuments(ws.id, formerOnly, admin);
  const [transfer, setTransfer] = useState<PrivateDocumentItem | null>(null);
  const [trash, setTrash] = useState<PrivateDocumentItem | null>(null);
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  if (!admin)
    return (
      <EmptyState
        icon={ShieldAlert}
        title="Only workspace owners and admins can see this list"
        className="mt-8"
      >
        Private pages are visible to their owner and the people they are shared with.
      </EmptyState>
    );

  return (
    <div>
      <PageHeader
        title="Private pages"
        description="Titles and owners only: private content stays private, also from admins."
      />
      <Checkbox
        className="mb-4"
        checked={formerOnly}
        onChange={(e) => setFormerOnly(e.target.checked)}
        label="Only pages whose owner left the workspace"
      />
      {list.isPending ? (
        <LoadingRegion label="Loading private pages">
          <Skeleton className="h-24" />
        </LoadingRegion>
      ) : list.error ? (
        <Alert tone="error">{documentErrorMessage(list.error)}</Alert>
      ) : items.length === 0 ? (
        <EmptyState icon={Lock} title="No private pages">
          {formerOnly
            ? 'Every private page belongs to a current member.'
            : 'Nobody has a private page here yet.'}
        </EmptyState>
      ) : (
        <table className="w-full overflow-hidden rounded-lg border border-border bg-surface text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-2 font-medium">
                Page
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                Owner
              </th>
              <th scope="col" className="hidden px-4 py-2 font-medium sm:table-cell">
                Updated
              </th>
              <th scope="col" className="px-4 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((p) => (
              <tr key={p.id}>
                <td className="px-4 py-2.5">
                  <span className="flex items-center gap-2">
                    <DocIcon emoji={p.iconEmoji} />
                    <span className="truncate font-medium">{untitled(p.title)}</span>
                  </span>
                </td>
                <td className="px-4 py-2.5">
                  {p.owner.fullName ?? 'Former member'}{' '}
                  {!p.ownerIsMember && <Badge tone="warning">Left the workspace</Badge>}
                </td>
                <td className="hidden px-4 py-2.5 text-muted-foreground sm:table-cell">
                  {formatDate(p.updatedAt)}
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex justify-end gap-1">
                    <ServerButton
                      variant="ghost"
                      size="sm"
                      aria-label={`Transfer ${untitled(p.title)}`}
                      onClick={() => setTransfer(p)}
                    >
                      <UserRoundCog aria-hidden="true" /> Transfer
                    </ServerButton>
                    <ServerButton
                      variant="ghost"
                      size="sm"
                      aria-label={`Move ${untitled(p.title)} to the trash`}
                      onClick={() => setTrash(p)}
                    >
                      <Trash2 aria-hidden="true" />
                    </ServerButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {list.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          onClick={() => void list.fetchNextPage()}
        >
          Show more
        </Button>
      )}
      {transfer && <TransferDialog ws={ws} item={transfer} onClose={() => setTransfer(null)} />}
      {trash && (
        <TrashDialog
          ws={ws}
          page={{
            id: trash.id,
            title: trash.title,
            version: trash.version,
            access: 'NONE',
            ownerId: trash.owner.id,
            visibility: 'PRIVATE',
          }}
          open
          onOpenChange={(o) => !o && setTrash(null)}
        />
      )}
    </div>
  );
}

function TransferDialog({
  ws,
  item,
  onClose,
}: {
  ws: WorkspaceDetail;
  item: PrivateDocumentItem;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const transfer = useTransferOwner(ws.id);
  const members = useMembers(ws.id, { query: '', role: '', sort: 'NAME' }, 100);
  const { toast } = useToast();
  const [to, setTo] = useState('');
  // Not the current owner, not viewers (they can't own pages), and not yourself: an admin may not
  // take someone else's private page (that would be a way to read it).
  const candidates = (members.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (m) => m.userId !== item.owner.id && m.role !== 'VIEWER' && m.userId !== user?.id,
  );
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      busy={transfer.isPending}
      title={`Transfer “${untitled(item.title)}”`}
      description="The new owner can open and share the page. You still won't see its content."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={transfer.isPending}>
            Cancel
          </Button>
          <ServerButton
            disabled={!to}
            loading={transfer.isPending}
            onClick={() =>
              transfer.mutate(
                { id: item.id, newOwnerId: to, version: item.version },
                {
                  onSuccess: () => {
                    toast({ tone: 'success', title: 'Ownership transferred' });
                    onClose();
                  },
                },
              )
            }
          >
            Transfer
          </ServerButton>
        </>
      }
    >
      <div className="space-y-3">
        {transfer.error && <Alert tone="error">{documentErrorMessage(transfer.error)}</Alert>}
        <Select aria-label="New owner" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Choose a member…</option>
          {candidates.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.fullName} ({ROLE_LABEL[m.role]})
            </option>
          ))}
        </Select>
      </div>
    </Dialog>
  );
}
