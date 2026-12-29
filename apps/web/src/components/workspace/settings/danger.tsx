'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LogOut, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { workspaceApi } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys } from '@/lib/workspaces/hooks';
import { can } from '@/lib/workspaces/model';
import { LeaveDialog } from '../members';
import { useCurrentWorkspace } from '../workspace-gate';
import { SettingsCard } from './layout';

export function DangerZone() {
  const ws = useCurrentWorkspace();
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const isOwner = ws.role === 'OWNER';
  return (
    <>
      <SettingsCard
        title="Leave workspace"
        description={
          isOwner
            ? 'As the owner you can’t leave. Transfer ownership to another member first (Security tab).'
            : 'You’ll lose access right away. Someone will need to invite you again to come back.'
        }
        footer={
          <ServerButton variant="secondary" onClick={() => setLeaveOpen(true)} disabled={isOwner}>
            <LogOut aria-hidden="true" /> Leave workspace
          </ServerButton>
        }
      />
      <SettingsCard
        tone="danger"
        title="Delete workspace"
        description={
          can(ws, 'DELETE')
            ? 'Members lose access immediately. You can restore it from “Deleted workspaces” for 30 days; after that it is permanently purged.'
            : 'Only the owner can delete this workspace.'
        }
        footer={
          can(ws, 'DELETE') ? (
            <ServerButton variant="danger" onClick={() => setDeleteOpen(true)}>
              <Trash2 aria-hidden="true" /> Delete workspace
            </ServerButton>
          ) : undefined
        }
      />
      {!isOwner && <LeaveDialog open={leaveOpen} onOpenChange={setLeaveOpen} />}
      {can(ws, 'DELETE') && <DeleteDialog open={deleteOpen} onOpenChange={setDeleteOpen} />}
    </>
  );
}

function DeleteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  const [confirmName, setConfirmName] = useState('');
  const [password, setPassword] = useState('');
  const del = useMutation({
    mutationFn: () => workspaceApi.remove(ws.id, { password, confirmName }),
    onSuccess: () => {
      toast({
        title: `${ws.name} was deleted`,
        description: 'You can restore it for 30 days from Deleted workspaces.',
      });
      qc.removeQueries({ queryKey: keys.workspace(ws.slug) });
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      router.replace('/app/deleted');
    },
    onError: () => setPassword(''),
  });
  const close = (o: boolean) => {
    if (!o) {
      setConfirmName('');
      setPassword('');
      del.reset();
    }
    onOpenChange(o);
  };
  const nameMatches = confirmName === ws.name;
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      busy={del.isPending}
      title={`Delete ${ws.name}?`}
      description="All members lose access immediately. The workspace can be restored by you for 30 days, then it's purged for good."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (nameMatches && password) del.mutate();
        }}
        className="space-y-4"
      >
        {del.error && !isCode(del.error, 'INVALID_CURRENT_PASSWORD', 'CONFIRMATION_MISMATCH') && (
          <Alert tone="error">{workspaceErrorMessage(del.error)}</Alert>
        )}
        <Field
          label={
            <>
              Type <span className="font-mono font-semibold">{ws.name}</span> to confirm
            </>
          }
          error={
            isCode(del.error, 'CONFIRMATION_MISMATCH')
              ? workspaceErrorMessage(del.error)
              : undefined
          }
        >
          <Input
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            maxLength={80}
          />
        </Field>
        <Field
          label="Your password"
          error={
            isCode(del.error, 'INVALID_CURRENT_PASSWORD') ? 'Your password is incorrect' : undefined
          }
        >
          <PasswordInput
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            maxLength={512}
          />
        </Field>
        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={() => close(false)} disabled={del.isPending}>
            Cancel
          </Button>
          <ServerButton
            type="submit"
            variant="danger"
            loading={del.isPending}
            disabled={!nameMatches || !password}
          >
            Delete workspace
          </ServerButton>
        </div>
      </form>
    </Dialog>
  );
}
