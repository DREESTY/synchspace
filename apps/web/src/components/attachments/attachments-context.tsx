'use client';

import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, FileText, ImageIcon, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AttachmentView } from '@/lib/api/types';
import { attachmentErrorMessage } from '@/lib/attachments/errors';
import { isImageType } from '@/lib/attachments/files';
import { addToList } from '@/lib/attachments/hooks';
import { uploadAttachment } from '@/lib/attachments/upload';
import { cn } from '@/lib/cn';
import { getConnectivity } from '@/lib/net/connectivity';
import { useToast } from '@/components/ui/toast';

export interface UploadItem {
  key: number;
  name: string;
  image: boolean;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
}

interface AttachmentsApi {
  workspaceId: string;
  documentId: string;
  /** From the page's REST access: decides what is offered. The server enforces it anyway. */
  canEdit: boolean;
  uploads: UploadItem[];
  /** Uploads files; `onUploaded` runs for each one the server accepted (e.g. insert it). */
  uploadFiles: (files: File[], onUploaded?: (a: AttachmentView) => void) => void;
  dismiss: (key: number) => void;
}

const Ctx = createContext<AttachmentsApi | null>(null);

export function useAttachmentsContext(): AttachmentsApi {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAttachmentsContext must be used inside <AttachmentsProvider>');
  return c;
}

/** Optional variant for components that also render outside a page (tests, previews). */
export function useOptionalAttachments(): AttachmentsApi | null {
  return useContext(Ctx);
}

/**
 * One page's attachments: shared by the editor (images and PDF cards, paste and drop) and the
 * Files section, so an upload from either shows up in both, and one tray shows progress.
 */
export function AttachmentsProvider({
  workspaceId,
  documentId,
  canEdit,
  children,
}: {
  workspaceId: string;
  documentId: string;
  canEdit: boolean;
  children: ReactNode;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const nextKey = useRef(1);
  const controllers = useRef(new Map<number, AbortController>());

  useEffect(() => {
    const live = controllers.current;
    return () => {
      for (const c of live.values()) c.abort();
      live.clear();
    };
  }, [documentId]);

  const patch = useCallback((key: number, p: Partial<UploadItem>) => {
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...p } : u)));
  }, []);

  const uploadFiles = useCallback(
    (files: File[], onUploaded?: (a: AttachmentView) => void) => {
      if (getConnectivity() !== 'online') {
        toast({
          tone: 'info',
          title: "Files can't be uploaded offline",
          description: 'Nothing was added. Try again once you are back online.',
        });
        return;
      }
      for (const file of files) {
        const key = nextKey.current++;
        const controller = new AbortController();
        controllers.current.set(key, controller);
        setUploads((list) => [
          ...list,
          {
            key,
            name: file.name || 'file',
            image: isImageType(file.type),
            progress: 0,
            status: 'uploading',
          },
        ]);
        uploadAttachment(workspaceId, documentId, file, {
          signal: controller.signal,
          onProgress: (f) => patch(key, { progress: f }),
        })
          .then((att) => {
            patch(key, { status: 'done', progress: 1 });
            addToList(qc, workspaceId, documentId, att);
            onUploaded?.(att);
            setTimeout(() => setUploads((l) => l.filter((u) => u.key !== key)), 4000);
          })
          .catch((e: unknown) => {
            if (e instanceof DOMException && e.name === 'AbortError') {
              setUploads((l) => l.filter((u) => u.key !== key));
              return;
            }
            patch(key, { status: 'error', error: attachmentErrorMessage(e) });
          })
          .finally(() => controllers.current.delete(key));
      }
    },
    [workspaceId, documentId, patch, qc, toast],
  );

  const dismiss = useCallback((key: number) => {
    controllers.current.get(key)?.abort();
    setUploads((l) => l.filter((u) => u.key !== key));
  }, []);

  const value = useMemo(
    () => ({ workspaceId, documentId, canEdit, uploads, uploadFiles, dismiss }),
    [workspaceId, documentId, canEdit, uploads, uploadFiles, dismiss],
  );
  return (
    <Ctx.Provider value={value}>
      {children}
      <UploadTray uploads={uploads} onDismiss={dismiss} />
    </Ctx.Provider>
  );
}

/** Progress of uploads in flight, bottom right; announced politely, errors assertively. */
function UploadTray({
  uploads,
  onDismiss,
}: {
  uploads: UploadItem[];
  onDismiss: (key: number) => void;
}) {
  return (
    <div
      aria-label="Uploads"
      role="region"
      className={cn(
        'fixed bottom-4 right-4 z-50 w-[min(22rem,calc(100vw-2rem))] space-y-2',
        uploads.length === 0 && 'hidden',
      )}
    >
      {uploads.map((u) => {
        const Icon =
          u.status === 'done'
            ? CheckCircle2
            : u.status === 'error'
              ? AlertTriangle
              : u.image
                ? ImageIcon
                : FileText;
        const pct = Math.round(u.progress * 100);
        return (
          <div
            key={u.key}
            data-testid="upload-item"
            data-status={u.status}
            className="rounded-lg border border-border bg-background p-3 shadow-lg"
          >
            <div className="flex items-start gap-2">
              <Icon
                aria-hidden="true"
                className={cn(
                  'mt-0.5 size-4 shrink-0',
                  u.status === 'done' && 'text-success',
                  u.status === 'error' && 'text-danger',
                  u.status === 'uploading' && 'text-muted-foreground',
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium" title={u.name}>
                  {u.name}
                </p>
                {u.status === 'uploading' && (
                  <>
                    <div
                      role="progressbar"
                      aria-label={`Uploading ${u.name}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className="h-full bg-primary transition-[width]"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
                      {pct < 100 ? `Uploading… ${pct}%` : 'Checking the file…'}
                    </p>
                  </>
                )}
                {u.status === 'done' && (
                  <p className="text-xs text-muted-foreground" role="status">
                    Uploaded
                  </p>
                )}
                {u.status === 'error' && (
                  <p className="text-xs text-danger" role="alert">
                    {u.error}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => onDismiss(u.key)}
                aria-label={
                  u.status === 'uploading' ? `Cancel upload of ${u.name}` : `Dismiss ${u.name}`
                }
                className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
