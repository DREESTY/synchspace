'use client';

import { ImagePlus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { IconColor, WorkspaceDetail } from '@/lib/api/types';
import { assertSession } from '@/lib/api/client';
import { sessionEpoch } from '@/lib/auth/token-store';
import { putWithProgress, workspaceApi } from '@/lib/workspaces/api';
import { WorkspaceAvatar } from './avatars';

export const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const AVATAR_MAX_BYTES = 1024 * 1024;

/** Client-side pre-check; the server re-reads and decodes the stored object regardless. */
export function avatarFileProblem(file: File): string | null {
  if (!AVATAR_TYPES.includes(file.type)) return 'Use a PNG, JPEG or WebP image.';
  if (file.size > AVATAR_MAX_BYTES) return 'The image must be 1 MB or smaller.';
  if (file.size === 0) return 'That file is empty.';
  return null;
}

/** Presign → PUT straight to storage (with progress) → server validates and attaches it. */
export async function uploadAvatar(
  workspaceId: string,
  file: File,
  onProgress: (f: number) => void,
): Promise<WorkspaceDetail> {
  const upload = await workspaceApi.startAvatarUpload(workspaceId, {
    contentType: file.type,
    size: file.size,
  });
  const session = sessionEpoch();
  await putWithProgress(upload, file, onProgress);
  assertSession(session); // the transfer can outlast it
  return workspaceApi.confirmAvatarUpload(workspaceId, upload.uploadId);
}

/** Object URL for a local preview, revoked when replaced or unmounted. */
export function usePreviewUrl(file: File | null): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file) {
      setUrl(undefined);
      return;
    }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url;
}

export function UploadProgress({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  return (
    <div className="w-40">
      <div
        role="progressbar"
        aria-label="Upload progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">Uploading… {pct}%</p>
    </div>
  );
}

/**
 * Avatar picker with preview. `file` is the chosen (not yet uploaded) image; `currentUrl` the
 * stored one. Upload happens in the parent (after create, or on save in settings).
 */
export function AvatarPicker({
  name,
  iconColor,
  iconEmoji,
  currentUrl,
  file,
  onFile,
  onRemoveCurrent,
  progress,
  error,
  disabled,
  readOnly = false,
}: {
  readOnly?: boolean;
  name: string;
  iconColor?: IconColor | undefined;
  iconEmoji?: string | undefined;
  currentUrl?: string | undefined;
  file: File | null;
  onFile: (f: File | null, problem: string | null) => void;
  onRemoveCurrent?: (() => void) | undefined;
  progress?: number | null | undefined;
  error?: string | null | undefined;
  disabled?: boolean | undefined;
}) {
  const input = useRef<HTMLInputElement>(null);
  const preview = usePreviewUrl(file);
  const errId = useId();
  return (
    <div className="flex items-center gap-4">
      <WorkspaceAvatar
        name={name || 'W'}
        avatarUrl={preview ?? currentUrl}
        iconColor={iconColor}
        iconEmoji={iconEmoji}
        size="xl"
        className="ring-1 ring-border"
      />
      {!readOnly && (
        <div className="space-y-2">
          {progress != null ? (
            <UploadProgress value={progress} />
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={disabled}
                onClick={() => input.current?.click()}
                aria-describedby={error ? errId : undefined}
              >
                <ImagePlus aria-hidden="true" />{' '}
                {preview || currentUrl ? 'Change image' : 'Upload image'}
              </Button>
              {file && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onFile(null, null)}
                >
                  Cancel
                </Button>
              )}
              {!file && currentUrl && onRemoveCurrent && (
                <Button variant="ghost" size="sm" disabled={disabled} onClick={onRemoveCurrent}>
                  <Trash2 aria-hidden="true" /> Remove
                </Button>
              )}
            </div>
          )}
          <p className="text-xs text-muted-foreground">PNG, JPEG or WebP, up to 1 MB.</p>
          {error && (
            <p id={errId} className="text-xs font-medium text-danger" role="alert">
              {error}
            </p>
          )}
          <input
            ref={input}
            type="file"
            accept={AVATAR_TYPES.join(',')}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              e.target.value = '';
              if (f) onFile(f, avatarFileProblem(f));
            }}
          />
        </div>
      )}
    </div>
  );
}
