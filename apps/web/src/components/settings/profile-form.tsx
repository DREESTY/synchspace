'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { profileSchema, type MeResponse, type ProfileInput, type Theme } from '@syncspace/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { FullPageSpinner } from '@/components/ui/spinner';
import { ServerButton } from '@/components/ui/server-action';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useAuth } from '@/lib/auth/auth-context';
import { applyServerErrors } from '@/lib/forms';
import { applyTheme } from '@/lib/theme';
import { Section } from './section';

const THEMES: { value: Theme; label: string }[] = [
  { value: 'SYSTEM', label: 'System' },
  { value: 'LIGHT', label: 'Light' },
  { value: 'DARK', label: 'Dark' },
];

function timeZones(current: string): string[] {
  const all =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return Array.from(new Set([current, 'UTC', ...all])).sort();
}

export function ProfileSettings() {
  const { setUser } = useAuth();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(() => {
    setLoadError(null);
    api<MeResponse>('/api/v1/me').then(
      (m) => {
        setMe(m);
        applyTheme(m.theme);
      },
      (e: unknown) => setLoadError(errorMessage(e)),
    );
  }, []);
  useEffect(load, [load]);

  if (loadError) {
    return (
      <Alert tone="error" title="Couldn't load your profile">
        <p>{loadError}</p>
        <Button size="sm" variant="secondary" className="mt-3" onClick={load}>
          Try again
        </Button>
      </Alert>
    );
  }
  if (!me) return <FullPageSpinner label="Loading profile" />;
  return (
    <ProfileForm
      key={me.version}
      me={me}
      saved={saved}
      onSaved={(m) => {
        setSaved(true);
        setMe(m);
        setUser({
          id: m.id,
          email: m.email,
          username: m.username,
          fullName: m.fullName,
          emailVerified: m.emailVerified,
        });
        applyTheme(m.theme);
      }}
      onReload={load}
    />
  );
}

function ProfileForm({
  me,
  saved,
  onSaved,
  onReload,
}: {
  me: MeResponse;
  saved: boolean;
  onSaved: (m: MeResponse) => void;
  onReload: () => void;
}) {
  const [banner, setBanner] = useState<{
    tone: 'success' | 'error';
    text: string;
    conflict?: boolean;
  } | null>(null);
  const zones = useMemo(() => timeZones(me.timezone), [me.timezone]);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<ProfileInput>({
    resolver: zodResolver(profileSchema),
    defaultValues: {
      fullName: me.fullName,
      username: me.username,
      timezone: me.timezone,
      theme: me.theme,
    },
  });

  const onSubmit = handleSubmit(async (values) => {
    setBanner(null);
    try {
      const saved = await api<MeResponse>('/api/v1/me', {
        method: 'PATCH',
        body: { ...values, version: me.version },
      });
      onSaved(saved);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        setBanner({
          tone: 'error',
          text: 'Your profile was changed in another tab or device.',
          conflict: true,
        });
      } else if (!applyServerErrors(err, setError, ['fullName', 'username', 'timezone', 'theme'])) {
        setBanner({ tone: 'error', text: errorMessage(err) });
      }
    }
  });

  return (
    <Section title="Profile" description="How you appear to others in SyncSpace.">
      <form noValidate onSubmit={onSubmit} className="max-w-lg space-y-5">
        {saved && !banner && <Alert tone="success">Profile saved.</Alert>}
        {banner && (
          <Alert tone={banner.tone}>
            {banner.text}{' '}
            {banner.conflict && (
              <Button variant="link" onClick={onReload}>
                Load the latest version
              </Button>
            )}
          </Alert>
        )}
        <Field label="Full name" error={errors.fullName?.message}>
          <Input autoComplete="name" {...register('fullName')} />
        </Field>
        <Field
          label="Username"
          error={errors.username?.message}
          hint="Letters, numbers and underscores."
        >
          <Input
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            {...register('username')}
          />
        </Field>
        <Field label="Email" hint="Change it under Security.">
          <Input value={me.email} readOnly disabled />
        </Field>
        <Field label="Time zone" error={errors.timezone?.message}>
          <select
            className="flex h-10 w-full rounded-md border border-input bg-surface px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            {...register('timezone')}
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </Field>
        <fieldset>
          <legend className="text-sm font-medium">Theme</legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {THEMES.map((t) => (
              <label
                key={t.value}
                className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
              >
                <input
                  type="radio"
                  value={t.value}
                  className="accent-primary"
                  {...register('theme')}
                />
                {t.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex items-center gap-3">
          <ServerButton type="submit" loading={isSubmitting} disabled={!isDirty}>
            Save changes
          </ServerButton>
        </div>
      </form>
    </Section>
  );
}
