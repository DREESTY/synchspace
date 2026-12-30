'use client';

import { FileWarning } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { useAuth } from '@/lib/auth/auth-context';
import type { RefusalReason } from '@/lib/local/refused';
import { dismissSetAside, type SetAsideEntry, useSetAside } from '@/lib/local/set-aside';
import { formatDateTime } from '@/lib/workspaces/model';
import { useWorkspaces } from '@/lib/workspaces/hooks';
import { RecoveredEdits, REFUSAL_TEXT } from './recovered-edits';

const openers = new Set<() => void>();
/** Opens the panel from elsewhere (the page whose edits were refused). */
export function openSetAsidePanel(): void {
  for (const o of [...openers]) o();
}

const PAGE_GONE: readonly RefusalReason[] = ['access-revoked', 'not-found', 'document-deleted'];

/**
 * Edits the server never took (Phase 6 M4): a notice for as long as this user has any on this
 * device, and the panel to read, copy and delete them. They are the signed-in user's only, and
 * nothing here sends them anywhere.
 */
export function SetAside() {
  const { user, status } = useAuth();
  const userId = status === 'authenticated' ? (user?.id ?? null) : null;
  // A new user starts afresh: no open panel, no pending confirmation.
  return userId ? <SetAsideFor key={userId} userId={userId} /> : null;
}

function SetAsideFor({ userId }: { userId: string }) {
  const { entries, failed } = useSetAside(userId);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const opener = () => setOpen(true);
    openers.add(opener);
    return () => void openers.delete(opener);
  }, []);
  const count = entries.length;
  if (count === 0 && !open) return null;
  return (
    <>
      {count > 0 && (
        <div
          role="status"
          data-set-aside={count}
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border bg-warning/10 px-4 py-2 text-sm text-foreground sm:px-6"
        >
          <FileWarning className="size-4 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1">
            <strong className="font-medium">Edits that couldn’t be saved.</strong>{' '}
            {count === 1 ? 'One set of edits is' : `${count} sets of edits are`} set aside for you,
            not saved to the server.
          </p>
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Review
          </Button>
        </div>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Edits that couldn’t be saved"
        description="The server didn’t take these edits, and they are never sent again. They are kept here, only for you, until you delete them or sign out. To use the text, copy it into a page you can edit."
        className="max-w-2xl"
      >
        <div className="space-y-5">
          {failed && (
            <Alert tone="error">
              Some set-aside edits couldn’t be read from this device. Nothing was deleted: reload
              the app to try again.
            </Alert>
          )}
          {count === 0 && !failed && (
            <p className="text-sm text-muted-foreground">Nothing is set aside.</p>
          )}
          <ul className="space-y-5">
            {entries.map((e) => (
              <Entry key={e.id} entry={e} userId={userId} onOpenPage={() => setOpen(false)} />
            ))}
          </ul>
        </div>
      </Dialog>
    </>
  );
}

function Entry({
  entry,
  userId,
  onOpenPage,
}: {
  entry: SetAsideEntry;
  userId: string;
  onOpenPage: () => void;
}) {
  const workspaces = useWorkspaces();
  const ws = workspaces.data?.items.find((w) => w.id === entry.workspaceId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = entry.title?.trim() || 'Untitled page';

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await dismissSetAside(userId, entry);
    } catch {
      setError('Couldn’t delete these edits. They are still here: try again.');
      setBusy(false);
    }
  };

  return (
    <li className="space-y-2.5" aria-label={title}>
      <div>
        <h3 className="break-words text-sm font-medium">{title}</h3>
        <p className="text-xs text-muted-foreground">
          {ws ? `${ws.name} · ` : ''}Set aside {formatDateTime(new Date(entry.at).toISOString())}
        </p>
        <p className="mt-1.5 text-sm">{REFUSAL_TEXT[entry.reason]}</p>
        {entry.onlyInTab && (
          <p className="mt-1.5 text-sm text-danger">
            This device couldn’t store them: they are lost when this tab closes. Copy them now.
          </p>
        )}
      </div>
      <RecoveredEdits content={entry.content} />
      <div className="flex flex-wrap gap-2">
        {ws && !PAGE_GONE.includes(entry.reason) && (
          <Link
            href={`/w/${ws.slug}/d/${entry.pageId}`}
            onClick={onOpenPage}
            className={buttonVariants({ variant: 'secondary', size: 'sm' })}
          >
            Open the current page
          </Link>
        )}
        <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
          Delete these edits
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Delete these edits?"
        description={`Your unsaved edits to “${title}” are deleted from this device for good. They exist nowhere else. The page itself isn’t affected.`}
        confirmLabel="Delete edits"
        needsServer={false}
        busy={busy}
        error={error}
        onConfirm={() => void remove()}
      />
    </li>
  );
}
