'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CheckCircle2, Clock, Link2Off, MailWarning } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { Logo } from '@/components/logo';
import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FullPageSpinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { ApiError } from '@/lib/api/errors';
import type { InvitationPreview } from '@/lib/api/types';
import { useAuth } from '@/lib/auth/auth-context';
import { takeFragmentToken } from '@/lib/auth/fragment-token';
import { invitationApi } from '@/lib/workspaces/api';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys } from '@/lib/workspaces/hooks';
import { clearInviteToken, readInviteToken, stashInviteToken } from '@/lib/workspaces/invite-token';
import { formatDateTime, relativeTime, ROLE_DESCRIPTION, ROLE_LABEL } from '@/lib/workspaces/model';
import { WorkspaceAvatar } from './avatars';

/**
 * `undefined` until read; `null` if there is no usable token. A token in the link always wins
 * (a malformed one is just invalid); the stash only covers the return from signing in.
 */
export function resolveInviteToken(fromLink: string | null): string | null {
  if (fromLink === null) return readInviteToken();
  if (fromLink === '') return null;
  stashInviteToken(fromLink);
  return fromLink;
}

function useInviteToken(): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setToken(resolveInviteToken(takeFragmentToken()));
  }, []);
  return token;
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="mb-8">
        <Logo />
      </div>
      <main id="main" className="w-full max-w-[440px]">
        <Card className="p-6 sm:p-8">{children}</Card>
      </main>
    </div>
  );
}

function Final({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof Ban;
  title: string;
  children: ReactNode;
}) {
  return (
    <Frame>
      <div className="flex flex-col items-center text-center">
        <span className="mb-4 flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon className="size-5" aria-hidden="true" />
        </span>
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        <div className="mt-2 text-sm text-muted-foreground">{children}</div>
        <Link href="/app" className={buttonVariants({ variant: 'secondary', className: 'mt-6' })}>
          Go to SyncSpace
        </Link>
      </div>
    </Frame>
  );
}

const ENDED: Record<string, { icon: typeof Ban; title: string; text: string }> = {
  EXPIRED: {
    icon: Clock,
    title: 'This invitation has expired',
    text: 'Ask the person who invited you to send a new one.',
  },
  REVOKED: {
    icon: Ban,
    title: 'This invitation was revoked',
    text: 'It can no longer be used. Ask a workspace admin if you still need access.',
  },
  ACCEPTED: {
    icon: CheckCircle2,
    title: 'This invitation was already used',
    text: 'If you accepted it, the workspace is in your workspace list.',
  },
  REJECTED: {
    icon: Ban,
    title: 'This invitation was declined',
    text: 'Ask for a new invitation if you change your mind.',
  },
};
const ENDED_CODES: Record<string, string> = {
  INVITATION_EXPIRED: 'EXPIRED',
  INVITATION_REVOKED: 'REVOKED',
  INVITATION_ALREADY_USED: 'ACCEPTED',
};

/**
 * /invite#token=…: the token is read from the fragment (never sent to a server in a URL),
 * previewed without signing in, then accepted or declined by the signed-in invitee.
 */
export function InviteAcceptance() {
  const token = useInviteToken();
  const { status: auth, user } = useAuth();
  const router = useRouter();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [declined, setDeclined] = useState(false);
  const [ended, setEnded] = useState<string | null>(null);

  const preview = useQuery({
    queryKey: ['invite-preview', token],
    queryFn: () => invitationApi.preview(token!),
    enabled: !!token,
    retry: false,
    staleTime: Infinity,
  });

  const onEnded = (err: unknown) => {
    if (err instanceof ApiError && ENDED_CODES[err.code]) {
      clearInviteToken();
      setEnded(ENDED_CODES[err.code]!);
    }
  };
  const accept = useMutation({
    mutationFn: () => invitationApi.accept(token!),
    onSuccess: (res) => {
      clearInviteToken();
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      void qc.invalidateQueries({ queryKey: keys.myInvitations });
      toast({
        title: res.alreadyMember
          ? "You're already a member"
          : `Welcome to ${preview.data?.workspace?.name ?? 'the workspace'}`,
        ...(res.alreadyMember ? { description: 'Your role is unchanged.' } : {}),
      });
      router.replace(`/w/${res.slug}`);
    },
    onError: onEnded,
  });
  const reject = useMutation({
    mutationFn: () => invitationApi.reject(token!),
    onSuccess: () => {
      clearInviteToken();
      void qc.invalidateQueries({ queryKey: keys.myInvitations });
      setDeclined(true);
    },
    onError: onEnded,
  });

  const finished =
    !token ||
    (preview.error instanceof ApiError && preview.error.status === 404) ||
    (preview.data !== undefined && preview.data.status !== 'PENDING');
  // Nothing left to do with this token: don't let it resurface after a later sign-in.
  useEffect(() => {
    if (token !== undefined && finished) clearInviteToken();
  }, [token, finished]);

  if (token === undefined || auth === 'loading' || (token && preview.isPending)) {
    return <FullPageSpinner label="Loading invitation" />;
  }
  if (!token || (preview.error instanceof ApiError && preview.error.status === 404)) {
    return (
      <Final icon={Link2Off} title="This invitation link isn't valid">
        Check that you opened the whole link from the email, or ask for a new invitation.
      </Final>
    );
  }
  if (declined) {
    return (
      <Final icon={CheckCircle2} title="Invitation declined">
        We&apos;ve let the workspace know. You can close this page.
      </Final>
    );
  }
  const endedStatus =
    ended ?? (preview.data && preview.data.status !== 'PENDING' ? preview.data.status : null);
  if (endedStatus && ENDED[endedStatus]) {
    const e = ENDED[endedStatus];
    return (
      <Final icon={e.icon} title={e.title}>
        {e.text}
      </Final>
    );
  }
  if (preview.isError) {
    return (
      <Frame>
        <Alert tone="error" title="We couldn't load this invitation">
          <p>{workspaceErrorMessage(preview.error)}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => preview.refetch()}>
            Try again
          </Button>
        </Alert>
      </Frame>
    );
  }
  const p = preview.data as InvitationPreview;
  const name = p.workspace?.name ?? 'a workspace';
  const actionError: unknown = accept.error ?? reject.error;
  const mismatch =
    actionError instanceof ApiError && actionError.code === 'INVITATION_EMAIL_MISMATCH';
  const busy = accept.isPending || reject.isPending;

  return (
    <Frame>
      <div className="flex flex-col items-center text-center">
        {p.workspace ? (
          <WorkspaceAvatar
            name={p.workspace.name ?? ''}
            avatarUrl={p.workspace.avatarUrl}
            iconEmoji={p.workspace.iconEmoji}
            iconColor={p.workspace.iconColor}
            size="xl"
            className="mb-4 ring-1 ring-border"
          />
        ) : null}
        <h1 className="text-xl font-semibold tracking-tight">
          Join <span className="text-primary">{name}</span>
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {p.inviterName ?? 'Someone'} invited{' '}
          {p.emailHint ? (
            <strong className="font-medium text-foreground">{p.emailHint}</strong>
          ) : (
            'you'
          )}{' '}
          to join as{' '}
          <strong className="font-medium text-foreground">
            {ROLE_LABEL[p.role].toLowerCase()}
          </strong>
          .
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{ROLE_DESCRIPTION[p.role]}.</p>
        <p className="mt-3 text-xs text-muted-foreground">
          <time dateTime={p.expiresAt} title={formatDateTime(p.expiresAt)}>
            Expires {relativeTime(p.expiresAt)}
          </time>
        </p>
      </div>

      {actionError != null && (
        <Alert
          tone="error"
          className="mt-6"
          title={mismatch ? 'This invitation is for a different address' : undefined}
        >
          {mismatch ? (
            <p>
              You&apos;re signed in as {user?.email}. Sign in with the invited address
              {p.emailHint ? ` (${p.emailHint})` : ''} to accept.
            </p>
          ) : (
            <p>{workspaceErrorMessage(actionError)}</p>
          )}
        </Alert>
      )}

      {auth === 'authenticated' ? (
        <div className="mt-6 space-y-3">
          <p className="text-center text-xs text-muted-foreground">Signed in as {user?.email}</p>
          <div className="flex flex-col gap-2 sm:flex-row-reverse">
            <ServerButton
              className="flex-1"
              loading={accept.isPending}
              disabled={busy}
              onClick={() => accept.mutate()}
            >
              Accept invitation
            </ServerButton>
            <ServerButton
              variant="secondary"
              className="flex-1"
              loading={reject.isPending}
              disabled={busy}
              onClick={() => reject.mutate()}
            >
              Decline
            </ServerButton>
          </div>
          {mismatch && <SignInWithOther />}
        </div>
      ) : (
        <div className="mt-6 space-y-2">
          <Link href="/login?next=%2Finvite" className={buttonVariants({ className: 'w-full' })}>
            Sign in to accept
          </Link>
          <Link
            href="/register"
            className={buttonVariants({ variant: 'secondary', className: 'w-full' })}
          >
            Create an account
          </Link>
          <p className="flex items-start gap-2 pt-2 text-xs text-muted-foreground">
            <MailWarning className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            Use the invited address. New accounts find this invitation on their home page once the
            email is verified.
          </p>
        </div>
      )}
    </Frame>
  );
}

function SignInWithOther() {
  const { logout } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="link"
      className="mx-auto block text-xs"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        await logout(); // the token stays stashed in this tab for the next sign-in
        router.replace('/login?next=%2Finvite');
      }}
    >
      Sign in with another account
    </Button>
  );
}
