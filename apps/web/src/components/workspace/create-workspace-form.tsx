'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useFocusWhenIdle } from '@/lib/use-focus-when-idle';
import { z } from 'zod';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input, PrefixedInput } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/components/ui/toast';
import { ServerButton } from '@/components/ui/server-action';
import { sessionEpoch } from '@/lib/auth/token-store';
import { ApiError } from '@/lib/api/errors';
import type { IconColor } from '@/lib/api/types';
import { applyServerErrors } from '@/lib/forms';
import { workspaceApi } from '@/lib/workspaces/api';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { keys, putWorkspace } from '@/lib/workspaces/hooks';
import { slugFromName, slugProblem } from '@/lib/workspaces/model';
import { AvatarPicker, uploadAvatar } from './avatar-upload';
import { ColorPicker } from './color-picker';

export const workspaceFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80, 'Use at most 80 characters'),
  slug: z
    .string()
    .trim()
    .superRefine((s, ctx) => {
      const p = slugProblem(s);
      if (p) ctx.addIssue({ code: 'custom', message: p });
    }),
  description: z.string().max(500, 'Use at most 500 characters'),
});
type FormValues = z.infer<typeof workspaceFormSchema>;

export function CreateWorkspaceForm() {
  const router = useRouter();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [slugEdited, setSlugEdited] = useState(false);
  const [color, setColor] = useState<IconColor>('INDIGO');
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setValue,
    setError,
    setFocus,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(workspaceFormSchema),
    defaultValues: { name: '', slug: '', description: '' },
  });
  const busy = isSubmitting || progress !== null;
  const focusLater = useFocusWhenIdle(setFocus, busy);
  const name = watch('name');
  const description = watch('description');

  const nameField = register('name', {
    onChange: (e: { target: { value: string } }) => {
      if (!slugEdited) setValue('slug', e.target.value.trim() ? slugFromName(e.target.value) : '');
    },
  });

  const onSubmit = async (v: FormValues) => {
    setFormError(null);
    let created;
    try {
      created = await workspaceApi.create({
        name: v.name.trim(),
        slug: v.slug,
        ...(v.description.trim() ? { description: v.description.trim() } : {}),
        iconColor: color,
      });
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SLUG_TAKEN' || err.code === 'SLUG_RESERVED')) {
        setError('slug', { type: 'server', message: workspaceErrorMessage(err) });
        focusLater('slug');
      } else if (!applyServerErrors(err, setError, ['name', 'slug', 'description'])) {
        setFormError(workspaceErrorMessage(err));
      }
      return;
    }
    const session = sessionEpoch();
    putWorkspace(qc, created);
    if (file) {
      try {
        setProgress(0);
        const withAvatar = await uploadAvatar(created.id, file, setProgress);
        putWorkspace(qc, withAvatar);
      } catch (err) {
        if (sessionEpoch() !== session) return;
        toast({
          tone: 'error',
          title: 'Workspace created, but the image upload failed',
          description: `${workspaceErrorMessage(err)} You can add it in settings.`,
        });
      } finally {
        setProgress(null);
      }
    }
    if (sessionEpoch() !== session) return; // someone else's tab by now
    await workspaceApi.switchTo(created.id).catch(() => {});
    void qc.invalidateQueries({ queryKey: keys.workspaces });
    toast({ title: `${created.name} is ready`, description: 'Invite your team to get started.' });
    router.push(`/w/${created.slug}`);
  };

  return (
    <div className="mx-auto max-w-xl">
      <PageHeader
        title="Create a workspace"
        description="A shared home for your team's members and, soon, documents and projects."
      />
      <Card className="p-5 sm:p-6">
        <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
          {formError && <Alert tone="error">{formError}</Alert>}
          <AvatarPicker
            name={name}
            iconColor={color}
            file={file}
            progress={progress}
            error={fileError}
            disabled={busy}
            onFile={(f, problem) => {
              setFileError(problem);
              setFile(problem ? null : f);
            }}
          />
          <div className="space-y-1.5">
            <p className="text-sm font-medium">Color</p>
            <ColorPicker value={color} onChange={setColor} disabled={busy} />
          </div>
          <Field label="Name" error={errors.name?.message}>
            <Input
              {...nameField}
              autoComplete="off"
              maxLength={80}
              placeholder="Acme Design"
              disabled={busy}
              autoFocus
            />
          </Field>
          <Field
            label="Address"
            error={errors.slug?.message}
            hint="Lowercase letters, digits and hyphens. You can change it later."
          >
            <PrefixedInput
              prefix="/w/"
              {...register('slug', { onChange: () => setSlugEdited(true) })}
              autoComplete="off"
              spellCheck={false}
              maxLength={48}
              placeholder="acme-design"
              disabled={busy}
            />
          </Field>
          <Field
            label="Description"
            error={errors.description?.message}
            hint={`${description.length}/500 · Optional`}
          >
            <Textarea
              {...register('description')}
              rows={3}
              maxLength={500}
              disabled={busy}
              placeholder="What is this workspace for?"
            />
          </Field>
          <div className="flex justify-end gap-2 border-t border-border pt-5">
            <Button variant="ghost" onClick={() => router.back()} disabled={busy}>
              Cancel
            </Button>
            <ServerButton type="submit" loading={busy}>
              {progress !== null ? 'Uploading image…' : 'Create workspace'}
            </ServerButton>
          </div>
        </form>
      </Card>
    </div>
  );
}
