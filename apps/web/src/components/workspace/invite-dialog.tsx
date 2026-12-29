'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { emailField } from '@syncspace/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { useFocusWhenIdle } from '@/lib/use-focus-when-idle';
import { z } from 'zod';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { ApiError } from '@/lib/api/errors';
import type { InvitableRole } from '@/lib/api/types';
import { invitationApi } from '@/lib/workspaces/api';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys } from '@/lib/workspaces/hooks';
import { ROLE_DESCRIPTION, ROLE_LABEL } from '@/lib/workspaces/model';
import { useCurrentWorkspace } from './workspace-gate';

const schema = z.object({ email: emailField, role: z.enum(['ADMIN', 'EDITOR', 'VIEWER']) });
type Values = z.infer<typeof schema>;

/** Field-level codes shown under the email input rather than as a banner. */
const EMAIL_CODES = ['ALREADY_MEMBER', 'INVITATION_PENDING', 'EMAIL_DOMAIN_NOT_ALLOWED'];

export function InviteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const { toast } = useToast();
  const roles = ws.invitableRoles.filter((r): r is InvitableRole => r !== 'OWNER');
  const preferred = ws.preferences?.defaultInviteRole;
  const defaultRole: InvitableRole =
    preferred && preferred !== 'OWNER' && roles.includes(preferred)
      ? preferred
      : roles.includes('EDITOR')
        ? 'EDITOR'
        : (roles[0] ?? 'VIEWER');
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { email: '', role: defaultRole },
  });
  const { register, handleSubmit, setError, setFocus, reset, watch, formState } = form;

  useEffect(() => {
    if (open) reset({ email: '', role: defaultRole });
  }, [open, reset, defaultRole]);

  const invite = useMutation({
    mutationFn: (v: Values) => invitationApi.create(ws.id, { email: v.email.trim(), role: v.role }),
    onSuccess: (inv) => {
      void qc.invalidateQueries({ queryKey: keys.invitations(ws.id) });
      void qc.invalidateQueries({ queryKey: keys.audit(ws.id) });
      toast({
        title: 'Invitation sent',
        description: `${inv.email} can join as ${ROLE_LABEL[inv.role].toLowerCase()}.`,
      });
      onOpenChange(false);
    },
    onError: (err) => {
      if (err instanceof ApiError && EMAIL_CODES.includes(err.code)) {
        setError('email', { type: 'server', message: workspaceErrorMessage(err) });
        focusLater('email');
      } else if (err instanceof ApiError && err.errors.some((e) => e.field === 'email')) {
        setError('email', { type: 'server', message: 'Enter a valid email address' });
        focusLater('email');
      }
    },
  });
  const focusLater = useFocusWhenIdle(setFocus, invite.isPending);
  const bannerError =
    invite.error &&
    !(
      invite.error instanceof ApiError &&
      (EMAIL_CODES.includes(invite.error.code) || invite.error.errors.length)
    )
      ? workspaceErrorMessage(invite.error)
      : null;
  const role = watch('role');

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) invite.reset();
        onOpenChange(o);
      }}
      busy={invite.isPending}
      title={`Invite to ${ws.name}`}
      description="They'll get an email with a link that's valid for a limited time. Invitations only work for the address you enter."
    >
      <form onSubmit={handleSubmit((v) => invite.mutate(v))} noValidate className="space-y-4">
        {bannerError && <Alert tone="error">{bannerError}</Alert>}
        <Field label="Email address" error={formState.errors.email?.message}>
          <Input
            {...register('email')}
            type="email"
            autoComplete="off"
            placeholder="name@company.com"
            autoFocus
            disabled={invite.isPending}
          />
        </Field>
        <Field label="Role" hint={ROLE_DESCRIPTION[role]}>
          <Select {...register('role')} disabled={invite.isPending}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={invite.isPending}>
            Cancel
          </Button>
          <ServerButton type="submit" loading={invite.isPending}>
            Send invitation
          </ServerButton>
        </div>
      </form>
    </Dialog>
  );
}
