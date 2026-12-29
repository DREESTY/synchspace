'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Mail, Users } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { ApiError } from '@/lib/api/errors';
import type { InvitableRole, Preferences } from '@/lib/api/types';
import { workspaceApi } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, putWorkspace } from '@/lib/workspaces/hooks';
import { can, ROLE_LABEL } from '@/lib/workspaces/model';
import { useCurrentWorkspace } from '../workspace-gate';
import { SettingsCard } from './layout';

const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function parseDomains(text: string): { domains: string[]; invalid: string[] } {
  const parts = text
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  const domains = [...new Set(parts)];
  return { domains, invalid: domains.filter((d) => !DOMAIN.test(d)) };
}

export function MemberSettings() {
  const ws = useCurrentWorkspace();
  const base = `/w/${ws.slug}`;
  return (
    <>
      <SettingsCard title="People" description="Manage who has access and what they can do.">
        <div className="grid gap-3 sm:grid-cols-2">
          <Shortcut
            href={`${base}/members`}
            icon={Users}
            title="Members"
            text={`${ws.memberCount} ${ws.memberCount === 1 ? 'member' : 'members'}; roles and removal`}
          />
          {can(ws, 'MANAGE_INVITATIONS') && (
            <Shortcut
              href={`${base}/invitations`}
              icon={Mail}
              title="Invitations"
              text="Pending, expired and past invitations"
            />
          )}
        </div>
      </SettingsCard>
      {ws.preferences && can(ws, 'UPDATE_SETTINGS') ? (
        <InvitationPolicy prefs={ws.preferences} />
      ) : (
        <SettingsCard
          title="Invitation policy"
          description="Only admins and the owner can view and change the invitation policy."
        />
      )}
    </>
  );
}

function Shortcut({
  href,
  icon: Icon,
  title,
  text,
}: {
  href: string;
  icon: typeof Users;
  title: string;
  text: string;
}) {
  return (
    <Link
      href={href}
      className="group flex items-center gap-3 rounded-lg border border-border p-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex size-9 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">{text}</span>
      </span>
      <ArrowRight
        className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
        aria-hidden="true"
      />
    </Link>
  );
}

function InvitationPolicy({ prefs }: { prefs: Preferences }) {
  const ws = useCurrentWorkspace();
  const qc = useQueryClient();
  const { toast } = useToast();
  const initial = () => ({
    adminsCanInvite: prefs.adminsCanInvite,
    domains: prefs.allowedEmailDomains.join(', '),
    days: String(prefs.invitationExpiryDays),
    role: (prefs.defaultInviteRole === 'OWNER'
      ? 'EDITOR'
      : prefs.defaultInviteRole) as InvitableRole,
  });
  const [v, setV] = useState(initial);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setV(initial());
  }, [prefs]);

  const parsed = parseDomains(v.domains);
  const days = Number(v.days);
  const daysError = !Number.isInteger(days) || days < 1 || days > 30 ? 'Choose 1 to 30 days' : null;
  const domainError = parsed.invalid.length
    ? `Not a valid domain: ${parsed.invalid.join(', ')}`
    : parsed.domains.length > 20
      ? 'Use at most 20 domains'
      : null;
  const dirty =
    v.adminsCanInvite !== prefs.adminsCanInvite ||
    parsed.domains.join(',') !== prefs.allowedEmailDomains.join(',') ||
    days !== prefs.invitationExpiryDays ||
    v.role !== prefs.defaultInviteRole;

  const save = useMutation({
    mutationFn: () =>
      workspaceApi.update(ws.id, {
        preferences: {
          adminsCanInvite: v.adminsCanInvite,
          allowedEmailDomains: parsed.domains,
          invitationExpiryDays: days,
          defaultInviteRole: v.role,
        },
        version: ws.version,
      }),
    onSuccess: (updated) => {
      putWorkspace(qc, updated);
      setTouched(false);
      toast({ title: 'Invitation policy saved' });
    },
    onError: (err) => {
      if (isCode(err, 'VERSION_CONFLICT'))
        void qc.invalidateQueries({ queryKey: keys.workspace(ws.slug) });
    },
  });
  const change = (patch: Partial<typeof v>) => {
    setTouched(true);
    setV((x) => ({ ...x, ...patch }));
  };
  const serverError = save.error
    ? save.error instanceof ApiError && save.error.errors.length
      ? save.error.errors.map((e) => e.message).join('; ')
      : workspaceErrorMessage(save.error)
    : null;

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!daysError && !domainError) save.mutate();
      }}
    >
      <SettingsCard
        title="Invitation policy"
        description="Applies to new invitations; existing ones keep their expiry."
        footer={
          <>
            <Button
              variant="ghost"
              disabled={!dirty || save.isPending}
              onClick={() => {
                setTouched(false);
                setV(initial());
                save.reset();
              }}
            >
              Discard
            </Button>
            <ServerButton
              type="submit"
              loading={save.isPending}
              disabled={!dirty || !!daysError || !!domainError}
            >
              Save policy
            </ServerButton>
          </>
        }
      >
        <fieldset disabled={save.isPending} className="space-y-5">
          <legend className="sr-only">Invitation policy</legend>
          {serverError && <Alert tone="error">{serverError}</Alert>}
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={v.adminsCanInvite}
              onChange={(e) => change({ adminsCanInvite: e.target.checked })}
              disabled={ws.role !== 'OWNER' && ws.role !== 'ADMIN'}
              className="mt-0.5 size-4 accent-[var(--primary)]"
            />
            <span>
              <span className="block text-sm font-medium">Admins can invite people</span>
              <span className="block text-xs text-muted-foreground">
                When off, only the owner can send invitations.
              </span>
            </span>
          </label>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Default role for invitations">
              <Select
                value={v.role}
                onChange={(e) => change({ role: e.target.value as InvitableRole })}
              >
                {(['ADMIN', 'EDITOR', 'VIEWER'] as const).map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Invitations expire after"
              error={daysError ?? undefined}
              hint="1 to 30 days"
            >
              <Input
                type="number"
                min={1}
                max={30}
                inputMode="numeric"
                value={v.days}
                onChange={(e) => change({ days: e.target.value })}
              />
            </Field>
          </div>
          <Field
            label="Allowed email domains"
            error={domainError ?? undefined}
            hint="Comma-separated, e.g. acme.com. Leave empty to allow any address."
          >
            <Textarea
              rows={2}
              value={v.domains}
              onChange={(e) => change({ domains: e.target.value })}
              placeholder="acme.com, acme.co.uk"
              spellCheck={false}
            />
          </Field>
        </fieldset>
      </SettingsCard>
    </form>
  );
}
