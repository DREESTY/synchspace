'use client';

import type { SessionView } from '@syncspace/shared';
import { Laptop } from 'lucide-react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ServerButton } from '@/components/ui/server-action';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { describeUserAgent } from '@/lib/user-agent';
import { Section } from './section';

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function relativeTime(iso: string, now = Date.now()): string {
  const diffS = Math.round((Date.parse(iso) - now) / 1000);
  const abs = Math.abs(diffS);
  if (abs < 60) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(diffS / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffS / 3600), 'hour');
  return rtf.format(Math.round(diffS / 86400), 'day');
}

export interface SessionsHandle {
  reload: () => void;
}

export const Sessions = forwardRef<SessionsHandle>(function Sessions(_props, ref) {
  const [sessions, setSessions] = useState<SessionView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const load = useCallback(() => {
    api<SessionView[]>('/api/v1/me/sessions').then(setSessions, (e: unknown) =>
      setError(errorMessage(e)),
    );
  }, []);
  useEffect(load, [load]);
  useImperativeHandle(ref, () => ({ reload: load }), [load]);

  const revoke = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await api(`/api/v1/me/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('Session signed out.');
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const revokeOthers = async () => {
    setBusy('others');
    setError(null);
    try {
      const r = await api<{ revoked: number }>('/api/v1/me/sessions?others=true', {
        method: 'DELETE',
      });
      setNotice(`Signed out ${r.revoked} other session${r.revoked === 1 ? '' : 's'}.`);
      setConfirmAll(false);
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const others = sessions?.filter((s) => !s.current).length ?? 0;

  return (
    <Section title="Active sessions" description="Devices currently signed in to your account.">
      <div className="space-y-4">
        {error && <Alert tone="error">{error}</Alert>}
        {notice && !error && <Alert tone="success">{notice}</Alert>}
        {sessions === null && !error && (
          <p className="text-sm text-muted-foreground">Loading sessions…</p>
        )}
        {sessions && (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {sessions.map((s) => (
              <li
                key={s.id}
                className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-3">
                  <Laptop
                    className="mt-0.5 size-5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="text-sm">
                    <p className="font-medium">
                      {describeUserAgent(s.userAgent)}
                      {s.current && (
                        <span className="ml-2 rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success">
                          This device
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Signed in {relativeTime(s.createdAt)} · Active {relativeTime(s.lastSeenAt)}
                      {s.rememberMe ? ' · Remembered for 30 days' : ''}
                    </p>
                  </div>
                </div>
                {!s.current && (
                  <ServerButton
                    size="sm"
                    variant="secondary"
                    loading={busy === s.id}
                    onClick={() => revoke(s.id)}
                    aria-label={`Sign out ${describeUserAgent(s.userAgent)}, signed in ${relativeTime(s.createdAt)}`}
                  >
                    Sign out
                  </ServerButton>
                )}
              </li>
            ))}
          </ul>
        )}
        {others > 0 &&
          (confirmAll ? (
            <div
              className="flex flex-wrap items-center gap-3 text-sm"
              role="group"
              aria-label="Confirm sign out of other sessions"
            >
              <span>
                Sign out of {others} other session{others === 1 ? '' : 's'}?
              </span>
              <ServerButton
                size="sm"
                variant="danger"
                loading={busy === 'others'}
                onClick={revokeOthers}
              >
                Sign out others
              </ServerButton>
              <Button size="sm" variant="ghost" onClick={() => setConfirmAll(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <ServerButton size="sm" variant="secondary" onClick={() => setConfirmAll(true)}>
              Sign out of all other sessions
            </ServerButton>
          ))}
      </div>
    </Section>
  );
});
