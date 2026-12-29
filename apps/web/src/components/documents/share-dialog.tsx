'use client';

import { Globe2, Lock, UserRound, X } from 'lucide-react';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { LoadingRegion, Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import type {
  DocumentAccess,
  DocumentAccessView,
  DocumentVisibility,
  GrantableAccess,
  Member,
  WorkspaceDetail,
} from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { cn } from '@/lib/cn';
import { NEEDS_SERVER, useServerReady } from '@/lib/net/connectivity';
import { documentErrorMessage } from '@/lib/documents/errors';
import {
  useDocumentAccess,
  useGrantAccess,
  useRevokeAccess,
  useSetVisibility,
  useTransferOwner,
} from '@/lib/documents/hooks';
import { useDebounced } from '@/lib/use-debounced';
import { ROLE_LABEL } from '@/lib/workspaces/model';
import { useMembers } from '@/lib/workspaces/hooks';

export const ACCESS_LABEL: Record<DocumentAccess, string> = {
  NONE: 'No access',
  VIEW: 'Can view',
  COMMENT: 'Can comment',
  EDIT: 'Can edit',
  MANAGE: 'Full access',
};

const GRANTABLE: GrantableAccess[] = ['VIEW', 'COMMENT', 'EDIT'];

/** Viewers are capped at COMMENT (GRANT_EXCEEDS_ROLE). */
const allowedFor = (role: Member['role'] | undefined, a: GrantableAccess) =>
  !(role === 'VIEWER' && a === 'EDIT');

/**
 * Who can open a page and how. Everyone who can see the page sees the summary (owner, visibility,
 * their own access); only those who may share (MANAGE) get the grant list and the controls; the
 * owner and workspace OWNER/ADMIN may transfer ownership. Only current members can be added.
 */
export function ShareDialog({
  ws,
  documentId,
  title,
  open,
  onOpenChange,
}: {
  ws: WorkspaceDetail;
  documentId: string;
  title: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const access = useDocumentAccess(ws.id, open ? documentId : undefined);
  const v = access.data;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Share “${title}”`}
      className="max-w-lg"
      description={v ? `Owned by ${v.owner.fullName ?? 'a former member'}.` : undefined}
    >
      {access.isPending ? (
        <LoadingRegion label="Loading sharing">
          <div className="space-y-3">
            <Skeleton className="h-16" />
            <Skeleton className="h-24" />
          </div>
        </LoadingRegion>
      ) : access.error || !v ? (
        <Alert tone="error">{documentErrorMessage(access.error)}</Alert>
      ) : (
        <div className="space-y-6">
          <p className="text-sm">
            Your access: <strong>{ACCESS_LABEL[v.yourAccess]}</strong>
          </p>
          <VisibilitySection ws={ws} view={v} />
          {v.canShare ? (
            <GrantsSection ws={ws} view={v} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Only people with full access to this page can change who it is shared with.
            </p>
          )}
          {v.canTransfer && <TransferSection ws={ws} view={v} />}
        </div>
      )}
    </Dialog>
  );
}

function VisibilitySection({ ws, view }: { ws: WorkspaceDetail; view: DocumentAccessView }) {
  const setVisibility = useSetVisibility(ws.id);
  const ready = useServerReady();
  const options: { value: DocumentVisibility; label: string; hint: string; icon: typeof Lock }[] = [
    {
      value: 'WORKSPACE',
      label: 'Workspace',
      hint: 'Every member can open it, as their role allows.',
      icon: Globe2,
    },
    {
      value: 'PRIVATE',
      label: 'Private',
      hint: 'Only the owner and people it is shared with. Workspace admins see the title, never the content.',
      icon: Lock,
    },
  ];
  return (
    <section aria-labelledby="share-visibility" className="space-y-2">
      <h3 id="share-visibility" className="text-sm font-medium">
        Visibility
      </h3>
      {setVisibility.error && (
        <Alert tone="error">{documentErrorMessage(setVisibility.error)}</Alert>
      )}
      <div
        role="radiogroup"
        aria-labelledby="share-visibility"
        className="grid gap-2 sm:grid-cols-2"
      >
        {options.map((o) => {
          const selected = view.visibility === o.value;
          const Icon = o.icon;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!view.canShare}
              // While saving: still focusable (a disabled button would drop keyboard focus).
              aria-disabled={setVisibility.isPending || !ready || undefined}
              title={ready ? undefined : NEEDS_SERVER}
              onClick={() =>
                !selected &&
                !setVisibility.isPending &&
                ready &&
                setVisibility.mutate({
                  id: view.documentId,
                  visibility: o.value,
                  version: view.version,
                })
              }
              className={cn(
                'rounded-lg border p-3 text-left text-sm transition-colors disabled:cursor-default',
                selected ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted',
                !view.canShare && !selected && 'opacity-60',
              )}
            >
              <span className="flex items-center gap-2 font-medium">
                <Icon className="size-4" aria-hidden="true" /> {o.label}
              </span>
              <span className="mt-1 block text-xs text-muted-foreground">{o.hint}</span>
            </button>
          );
        })}
      </div>
      {view.canShare && view.visibility === 'WORKSPACE' && (
        <p className="text-xs text-muted-foreground">
          Making it private keeps only the grants you set as owner.
        </p>
      )}
    </section>
  );
}

function GrantsSection({ ws, view }: { ws: WorkspaceDetail; view: DocumentAccessView }) {
  const grant = useGrantAccess(ws.id);
  const revoke = useRevokeAccess(ws.id);
  const ready = useServerReady();
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query, 250);
  const members = useMembers(ws.id, { query: debounced, role: '', sort: 'NAME' }, 20);
  const [userId, setUserId] = useState('');
  const [level, setLevel] = useState<GrantableAccess>('VIEW');
  const grants = view.grants ?? [];
  const granted = new Set(grants.map((g) => g.userId));
  const candidates = (members.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (m) => m.userId !== view.owner.id && !granted.has(m.userId),
  );
  const chosen = candidates.find((m) => m.userId === userId);
  const error = grant.error ?? revoke.error;

  return (
    <section aria-labelledby="share-people" className="space-y-3">
      <h3 id="share-people" className="text-sm font-medium">
        People with access
      </h3>
      {error && <Alert tone="error">{documentErrorMessage(error)}</Alert>}
      <ul className="divide-y divide-border rounded-lg border border-border">
        <li className="flex items-center gap-3 px-3 py-2 text-sm">
          <UserRound className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{view.owner.fullName ?? 'Former member'}</span>
          <Badge>{view.ownerIsMember ? 'Owner' : 'Owner (left the workspace)'}</Badge>
        </li>
        {grants.map((g) => (
          <li key={g.userId} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
            <UserRound className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              {g.fullName ?? 'Member'}{' '}
              <span className="text-xs text-muted-foreground">({ROLE_LABEL[g.role]})</span>
              {g.effectiveAccess !== g.access && (
                <span className="block text-xs text-muted-foreground">
                  Effective: {ACCESS_LABEL[g.effectiveAccess]} (limited by their role)
                </span>
              )}
            </span>
            <Select
              aria-label={`Access for ${g.fullName ?? 'member'}`}
              className="w-36"
              value={g.access}
              disabled={grant.isPending || !ready}
              title={ready ? undefined : NEEDS_SERVER}
              onChange={(e) =>
                grant.mutate({
                  id: view.documentId,
                  userId: g.userId,
                  access: e.target.value as GrantableAccess,
                })
              }
            >
              {GRANTABLE.map((a) => (
                <option key={a} value={a} disabled={!allowedFor(g.role, a)}>
                  {ACCESS_LABEL[a]}
                </option>
              ))}
            </Select>
            <ServerButton
              variant="ghost"
              size="sm"
              aria-label={`Remove access for ${g.fullName ?? 'member'}`}
              disabled={revoke.isPending}
              onClick={() => revoke.mutate({ id: view.documentId, userId: g.userId })}
            >
              <X aria-hidden="true" />
            </ServerButton>
          </li>
        ))}
      </ul>

      <form
        className="space-y-3 rounded-lg bg-muted/40 p-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!chosen) return;
          grant.mutate(
            { id: view.documentId, userId: chosen.userId, access: level },
            {
              onSuccess: () => {
                setUserId('');
                setQuery('');
              },
            },
          );
        }}
      >
        <Field label="Find a member">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Name or username"
            type="search"
          />
        </Field>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Select
            aria-label="Member"
            className="flex-1"
            value={userId}
            onChange={(e) => {
              setUserId(e.target.value);
              const m = candidates.find((c) => c.userId === e.target.value);
              if (m?.role === 'VIEWER' && level === 'EDIT') setLevel('COMMENT');
            }}
          >
            <option value="">
              {candidates.length ? 'Choose a member…' : 'No other members found'}
            </option>
            {candidates.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.fullName} ({ROLE_LABEL[m.role]})
              </option>
            ))}
          </Select>
          <Select
            aria-label="Access to give"
            className="sm:w-36"
            value={level}
            onChange={(e) => setLevel(e.target.value as GrantableAccess)}
          >
            {GRANTABLE.map((a) => (
              <option key={a} value={a} disabled={!allowedFor(chosen?.role, a)}>
                {ACCESS_LABEL[a]}
              </option>
            ))}
          </Select>
          <ServerButton type="submit" disabled={!chosen} loading={grant.isPending}>
            Share
          </ServerButton>
        </div>
      </form>
    </section>
  );
}

function TransferSection({ ws, view }: { ws: WorkspaceDetail; view: DocumentAccessView }) {
  const { user } = useAuth();
  const transfer = useTransferOwner(ws.id);
  const { toast } = useToast();
  const members = useMembers(ws.id, { query: '', role: '', sort: 'NAME' }, 100);
  const [to, setTo] = useState('');
  const [keep, setKeep] = useState<GrantableAccess | ''>('EDIT');
  const iAmOwner = user?.id === view.owner.id;
  const candidates = (members.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (m) => m.userId !== view.owner.id && m.role !== 'VIEWER',
  );
  return (
    <section aria-labelledby="share-transfer" className="space-y-3 border-t border-border pt-4">
      <h3 id="share-transfer" className="text-sm font-medium">
        Transfer ownership
      </h3>
      {transfer.error && <Alert tone="error">{documentErrorMessage(transfer.error)}</Alert>}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select
          aria-label="New owner"
          className="flex-1"
          value={to}
          onChange={(e) => setTo(e.target.value)}
        >
          <option value="">Choose the new owner…</option>
          {candidates.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.fullName} ({ROLE_LABEL[m.role]})
            </option>
          ))}
        </Select>
        {iAmOwner && (
          <Select
            aria-label="Your access afterwards"
            className="sm:w-44"
            value={keep}
            onChange={(e) => setKeep(e.target.value as GrantableAccess | '')}
          >
            <option value="">No access</option>
            {GRANTABLE.map((a) => (
              <option key={a} value={a}>
                Keep: {ACCESS_LABEL[a].toLowerCase()}
              </option>
            ))}
          </Select>
        )}
        <ServerButton
          variant="secondary"
          disabled={!to}
          loading={transfer.isPending}
          onClick={() =>
            transfer.mutate(
              {
                id: view.documentId,
                newOwnerId: to,
                version: view.version,
                ...(iAmOwner && keep ? { previousOwnerAccess: keep } : {}),
              },
              {
                onSuccess: () => {
                  setTo('');
                  toast({ tone: 'success', title: 'Ownership transferred' });
                },
              },
            )
          }
        >
          Transfer
        </ServerButton>
      </div>
    </section>
  );
}
