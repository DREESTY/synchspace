'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useFocusWhenIdle } from '@/lib/use-focus-when-idle';
import { z } from 'zod';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { Input, PrefixedInput } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { sessionEpoch } from '@/lib/auth/token-store';
import { ApiError } from '@/lib/api/errors';
import type { IconColor, WorkspaceDetail } from '@/lib/api/types';
import { applyServerErrors } from '@/lib/forms';
import { workspaceApi } from '@/lib/workspaces/api';
import { isCode, workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, putWorkspace } from '@/lib/workspaces/hooks';
import { can, slugProblem } from '@/lib/workspaces/model';
import { AvatarPicker, uploadAvatar } from '../avatar-upload';
import { ColorPicker } from '../color-picker';
import { useCurrentWorkspace } from '../workspace-gate';
import { SettingsCard } from './layout';

const EMOJI = /^[^\p{Cc}\s\p{L}\p{N}<>&"'`]{1,16}$/u;

const schema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80, 'Use at most 80 characters'),
  slug: z
    .string()
    .trim()
    .superRefine((s, ctx) => {
      const p = slugProblem(s);
      if (p) ctx.addIssue({ code: 'custom', message: p });
    }),
  description: z.string().max(500, 'Use at most 500 characters'),
  iconEmoji: z
    .string()
    .trim()
    .refine((e) => e === '' || EMOJI.test(e), 'Use a single emoji'),
});
type Values = z.infer<typeof schema>;

const valuesOf = (ws: WorkspaceDetail): Values => ({
  name: ws.name,
  slug: ws.slug,
  description: ws.description ?? '',
  iconEmoji: ws.iconEmoji ?? '',
});

export function GeneralSettings() {
  const ws = useCurrentWorkspace();
  const editable = can(ws, 'UPDATE_SETTINGS');
  const qc = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  const [color, setColor] = useState<IconColor>(ws.iconColor ?? 'INDIGO');
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [banner, setBanner] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: valuesOf(ws) });
  const { register, handleSubmit, reset, setError, setFocus, watch, formState } = form;
  const { errors, isDirty, isSubmitting } = formState;

  // Another tab/user saved: adopt the new values unless the user has unsaved edits.
  useEffect(() => {
    if (!form.formState.isDirty) reset(valuesOf(ws));
  }, [ws, reset, form.formState.isDirty]);

  const colorDirty = color !== (ws.iconColor ?? 'INDIGO');
  const dirty = isDirty || colorDirty || file !== null;
  const busy = isSubmitting || progress !== null;
  const focusLater = useFocusWhenIdle(setFocus, busy);

  const discard = () => {
    reset(valuesOf(ws));
    setColor(ws.iconColor ?? 'INDIGO');
    setFile(null);
    setFileError(null);
    setBanner(null);
  };

  const onSubmit = async (v: Values) => {
    setBanner(null);
    const session = sessionEpoch();
    let current = ws;
    const fieldsChanged = isDirty || colorDirty;
    if (fieldsChanged) {
      try {
        current = await workspaceApi.update(ws.id, {
          name: v.name.trim(),
          slug: v.slug,
          description: v.description.trim(),
          iconEmoji: v.iconEmoji.trim(),
          iconColor: color,
          version: ws.version,
        });
      } catch (err) {
        if (isCode(err, 'VERSION_CONFLICT')) {
          // Keep the user's edits; load the latest version so the next save can go through.
          await qc.invalidateQueries({ queryKey: keys.workspace(ws.slug) });
          setBanner({ tone: 'error', text: workspaceErrorMessage(err) });
        } else if (
          err instanceof ApiError &&
          (err.code === 'SLUG_TAKEN' || err.code === 'SLUG_RESERVED')
        ) {
          setError('slug', { type: 'server', message: workspaceErrorMessage(err) });
          focusLater('slug');
        } else if (
          !applyServerErrors(err, setError, ['name', 'slug', 'description', 'iconEmoji'])
        ) {
          setBanner({ tone: 'error', text: workspaceErrorMessage(err) });
        }
        return;
      }
    }
    if (file) {
      try {
        setProgress(0);
        current = await uploadAvatar(ws.id, file, setProgress);
        setFile(null);
      } catch (err) {
        setFileError(workspaceErrorMessage(err));
      } finally {
        setProgress(null);
      }
    }
    if (sessionEpoch() !== session) return; // someone else's cache by now
    putWorkspace(qc, current, ws.slug);
    reset(valuesOf(current));
    setColor(current.iconColor ?? 'INDIGO');
    toast({ title: 'Changes saved' });
    if (current.slug !== ws.slug) router.replace(`/w/${current.slug}/settings`);
  };

  const removeAvatar = useMutation({
    mutationFn: () => workspaceApi.removeAvatar(ws.id),
    onSuccess: async () => {
      setConfirmRemove(false);
      await qc.invalidateQueries({ queryKey: keys.workspace(ws.slug) });
      void qc.invalidateQueries({ queryKey: keys.workspaces });
      toast({ title: 'Image removed' });
    },
  });

  const name = watch('name');
  const description = watch('description');
  const emoji = watch('iconEmoji');

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate>
      <SettingsCard
        title="General"
        description={
          editable
            ? 'How the workspace appears to members.'
            : 'Only admins and the owner can change these details.'
        }
        footer={
          editable ? (
            <>
              {dirty && !busy && (
                <span className="mr-auto hidden text-xs text-muted-foreground sm:block">
                  You have unsaved changes
                </span>
              )}
              <Button variant="ghost" onClick={discard} disabled={!dirty || busy}>
                Discard
              </Button>
              <ServerButton type="submit" loading={busy} disabled={!dirty}>
                {progress !== null ? 'Uploading…' : 'Save changes'}
              </ServerButton>
            </>
          ) : undefined
        }
      >
        <fieldset disabled={!editable || busy} className="space-y-5">
          <legend className="sr-only">Workspace details</legend>
          {banner && <Alert tone={banner.tone}>{banner.text}</Alert>}
          <AvatarPicker
            name={name}
            iconColor={color}
            iconEmoji={emoji.trim() || undefined}
            currentUrl={ws.avatarUrl}
            file={file}
            progress={progress}
            error={fileError}
            disabled={!editable || busy}
            readOnly={!editable}
            onFile={(f, problem) => {
              setFileError(problem);
              setFile(problem ? null : f);
            }}
            onRemoveCurrent={editable ? () => setConfirmRemove(true) : undefined}
          />
          <div className="grid gap-5 sm:grid-cols-[1fr_7rem]">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Color</p>
              <ColorPicker value={color} onChange={setColor} disabled={!editable || busy} />
            </div>
            <Field label="Emoji" error={errors.iconEmoji?.message} hint="Optional">
              <Input
                {...register('iconEmoji')}
                maxLength={16}
                placeholder="🚀"
                autoComplete="off"
              />
            </Field>
          </div>
          <Field label="Name" error={errors.name?.message}>
            <Input {...register('name')} maxLength={80} autoComplete="off" />
          </Field>
          <Field
            label="Address"
            error={errors.slug?.message}
            hint="Changing it breaks links to the old address."
          >
            <PrefixedInput
              prefix="/w/"
              {...register('slug')}
              maxLength={48}
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
          <Field
            label="Description"
            error={errors.description?.message}
            hint={`${description.length}/500`}
          >
            <Textarea {...register('description')} rows={3} maxLength={500} />
          </Field>
        </fieldset>
      </SettingsCard>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={(o) => {
          setConfirmRemove(o);
          if (!o) removeAvatar.reset();
        }}
        title="Remove the workspace image?"
        description="The workspace will show its emoji or initial instead."
        confirmLabel="Remove image"
        busy={removeAvatar.isPending}
        error={removeAvatar.error ? workspaceErrorMessage(removeAvatar.error) : null}
        onConfirm={() => removeAvatar.mutate()}
      />
    </form>
  );
}
