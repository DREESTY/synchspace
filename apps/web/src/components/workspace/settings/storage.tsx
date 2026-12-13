'use client';

import { formatBytes } from '@/lib/attachments/files';
import { useStorageUsage } from '@/lib/attachments/hooks';
import { workspaceErrorMessage } from '@/lib/workspaces/errors';
import { useCurrentWorkspace } from '../workspace-gate';
import { SettingsCard } from './layout';

/** Space used by images and PDFs attached to the workspace's pages, against its quota. */
export function StorageSettings() {
  const ws = useCurrentWorkspace();
  const usage = useStorageUsage(ws.id);
  const u = usage.data;
  const pct =
    u && u.quotaBytes > 0 ? Math.min(100, Math.round((u.usedBytes / u.quotaBytes) * 100)) : 0;
  return (
    <SettingsCard
      title="Storage"
      description="Images and PDFs attached to pages, including pages in the trash. Files go when they are deleted or their page is deleted for good."
    >
      {usage.isPending ? (
        <div className="h-2 w-full animate-pulse rounded-full bg-muted" aria-hidden="true" />
      ) : usage.isError ? (
        <p role="alert" className="text-sm text-danger">
          {workspaceErrorMessage(usage.error)}
        </p>
      ) : (
        u && (
          <div>
            <div
              role="meter"
              aria-label="Workspace storage used"
              aria-valuemin={0}
              aria-valuemax={u.quotaBytes}
              aria-valuenow={u.usedBytes}
              aria-valuetext={`${formatBytes(u.usedBytes)} of ${formatBytes(u.quotaBytes)}`}
              className="h-2 overflow-hidden rounded-full bg-muted"
            >
              <div
                className={pct >= 90 ? 'h-full bg-danger' : 'h-full bg-primary'}
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="mt-2 text-sm">
              {formatBytes(u.usedBytes)} of {formatBytes(u.quotaBytes)} used
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              PNG, JPEG, WebP and PDF, up to {formatBytes(u.maxFileBytes)} per file.
            </p>
          </div>
        )
      )}
    </SettingsCard>
  );
}
