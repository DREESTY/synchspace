'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Crown, History, KeyRound } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { PasswordInput } from '@/components/ui/password-input';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import type { Member } from '@/lib/api/types';
import { memberApi } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, putWorkspace, useMembers } from '@/lib/workspaces/hooks';
import { can, ROLE_LABEL } from '@/lib/workspaces/model';
import { useCurrentWorkspace } from '../workspace-gate';
import { SettingsCard } from './layout';

export function SecuritySettings() {
  const ws = useCurrentWorkspace();
  const [open, setOpen] = useState(false);
  const isOwner = can(ws, 'TRANSFER_OWNERSHIP');
  return (
    <>
      <SettingsCard title="Access" description="How access to this workspace is controlled.">
        <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
          <Info label="Owner">
            {ws.owner.fullName}
            {ws.owner.username ? ` (@${ws.owner.username})` : ''}
          </Info>
          <Info label="Your role">{ROLE_LABEL[ws.role]}</Info>
          <Info label="Members">{ws.memberCount}</Info>
          <Info label="Allowed email domains">
            {ws.preferences
              ? ws.preferences.allowedEmailDomains.length
                ? ws.preferences.allowedEmailDomains.join(', ')
                : 'Any address'
              : 'Visible to admins'}
          </Info>
        </dl>
        <ul className="mt-5 space-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
          <li className="flex gap-2">
            <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
            Invitation links are single-use, expire, and only work for the invited, verified
            address.
          </li>
          <li className="flex gap-2">
            <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
            Role changes and removals apply on the member&apos;s next request.
          </li>
          <li className="flex gap-2">
            <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
            Deleting the workspace and transferring ownership require the owner&apos;s password.
          </li>
        </ul>
        {can(ws, 'VIEW_AUDIT_LOG') && (
          <Link
            href={`/w/${ws.slug}/activity`}
            className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
          >
            <History className="size-4" aria-hidden="true" /> Review the audit history{' '}
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        )}
      </SettingsCard>

      <SettingsCard
        title="Transfer ownership"
        description={
          isOwner
            ? 'Make another member the owner of this workspace.'
            : `Only the owner (${ws.owner.fullName}) can transfer ownership.`
        }
        footer={
          isOwner ? (
            <ServerButton
              variant="secondary"
              onClick={() => setOpen(true)}
              disabled={ws.memberCount < 2}
            >
              <Crown aria-hidden="true" /> Transfer ownership
            </ServerButton>
          ) : undefined
        }
      >
        {isOwner && ws.memberCount < 2 && (
          <p className="text-sm text-muted-foreground">
            Invite someone first: ownership can only go to an existing member.
          </p>
        )}
      </SettingsCard>
      {isOwner && <TransferDialog open={open} onOpenChange={setOpen} />}
    </>
  );
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words">{children}</dd>
    </div>
  );
}

export function TransferDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const { toast } = useToast();
  const members = useMembers(open ? ws.id : undefined, { query: '', role: '', sort: 'NAME' }, 100);
  const [target, setTarget] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<'choose' | 'confirm'>('choose');
  const candidates = useMemo(
    () =>
      (members.data?.pages.flatMap((p) => p.items) ?? []).filter(
        (m: Member) => !m.you && m.role !== 'OWNER',
      ),
    [members.data],
  );
  const chosen = candidates.find((m) => m.userId === target);

  const transfer = useMutation({
    mutationFn: () =>
      memberApi.transferOwnership(ws.id, { newOwnerId: target, password, version: ws.version }),
    onSuccess: (updated) => {
      putWorkspace(qc, updated);
      void qc.invalidateQueries({ queryKey: keys.members(ws.id) });
      void qc.invalidateQueries({ queryKey: keys.audit(ws.id) });
      toast({
        title: 'Ownership transferred',
        description: `${chosen?.fullName ?? 'The new owner'} now owns ${ws.name}. You're an admin.`,
      });
      close(false);
    },
    onError: (err) => {
      setPassword('');
      if (isCode(err, 'VERSION_CONFLICT', 'MEMBER_NOT_FOUND', 'NEW_OWNER_INACTIVE')) {
        void qc.invalidateQueries({ queryKey: keys.workspace(ws.slug) });
        void qc.invalidateQueries({ queryKey: keys.members(ws.id) });
        setStep('choose');
      }
    },
  });

  const close = (o: boolean) => {
    if (!o) {
      setTarget('');
      setPassword('');
      setStep('choose');
      transfer.reset();
    }
    onOpenChange(o);
  };
  const wrongPassword = isCode(transfer.error, 'INVALID_CURRENT_PASSWORD');

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      busy={transfer.isPending}
      title="Transfer ownership"
      description={
        step === 'choose'
          ? 'Choose the member who will become the owner.'
          : 'Confirm with your password.'
      }
    >
      {transfer.error && !wrongPassword && (
        <Alert tone="error" className="mb-4">
          {workspaceErrorMessage(transfer.error)}
        </Alert>
      )}
      {step === 'choose' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (chosen) setStep('confirm');
          }}
          className="space-y-4"
        >
          <Field
            label="New owner"
            hint={
              members.isPending
                ? 'Loading members…'
                : candidates.length === 0
                  ? 'No other members yet.'
                  : undefined
            }
          >
            <Select
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              disabled={members.isPending || candidates.length === 0}
            >
              <option value="">Select a member…</option>
              {candidates.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.fullName} · {ROLE_LABEL[m.role]}
                  {m.email ? ` · ${m.email}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
            <p className="font-medium">What happens</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted-foreground">
              <li>They become the owner, with full control including deletion.</li>
              <li>You become an admin. You can&apos;t undo this yourself.</li>
              <li>Only the new owner can transfer ownership back or manage admins.</li>
              <li>Both of you get an email, and it&apos;s recorded in the audit history.</li>
            </ul>
          </div>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!chosen}>
              Continue
            </Button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password) transfer.mutate();
          }}
          className="space-y-4"
        >
          <p className="text-sm">
            Make <strong className="font-semibold">{chosen?.fullName}</strong> the owner of{' '}
            <strong className="font-semibold">{ws.name}</strong>?
          </p>
          <Field
            label="Your password"
            error={wrongPassword ? 'Your password is incorrect' : undefined}
          >
            <PasswordInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus
              maxLength={512}
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => setStep('choose')} disabled={transfer.isPending}>
              Back
            </Button>
            <ServerButton
              type="submit"
              variant="danger"
              loading={transfer.isPending}
              disabled={!password}
            >
              Transfer ownership
            </ServerButton>
          </div>
        </form>
      )}
    </Dialog>
  );
}
