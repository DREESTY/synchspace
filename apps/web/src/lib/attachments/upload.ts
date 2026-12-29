import type { AttachmentView } from '../api/types';
import { assertSession } from '../api/client';
import { ApiError } from '../api/errors';
import { sessionEpoch } from '../auth/token-store';
import { putWithProgress } from '../storage/put';
import { attachmentApi } from './api';
import { UploadError } from './errors';
import { acceptedTypeOf } from './files';

export interface UploadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Uploads one file to a page: ask the server for a presigned URL (it checks access, type, size and
 * quota first, so a refused file sends no bytes), PUT the bytes straight to storage with progress,
 * then confirm (the server validates the bytes). Resolves with the stored attachment; anything that
 * fails leaves nothing behind in the page (the caller inserts a node only on success).
 */
export async function uploadAttachment(
  ws: string,
  doc: string,
  file: File,
  opts: UploadOptions = {},
): Promise<AttachmentView> {
  const type = acceptedTypeOf(file);
  if (!type) {
    throw new UploadError(
      `${file.name || 'This file'} can't be attached: only PNG, JPEG and WebP images and PDF files.`,
    );
  }
  const ticket = await attachmentApi.start(
    ws,
    doc,
    { filename: file.name || 'file', contentType: type, size: file.size },
    opts.signal,
  );
  const session = sessionEpoch();
  if (file.size > ticket.maxBytes) throw new UploadError('This file is too large.');
  await putWithProgress(ticket, file, (f) => opts.onProgress?.(f), opts.signal);
  let incompleteRetried = false;
  let busyRetries = 0;
  for (;;) {
    assertSession(session); // the transfer can outlast it
    try {
      return await attachmentApi.confirm(ws, doc, ticket.uploadId, opts.signal);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      // Storage can take a moment to show a just-written object: retry once.
      if (e.code === 'UPLOAD_INCOMPLETE' && !incompleteRetried) {
        incompleteRetried = true;
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      // The server checks only a few files at a time: wait a little longer each time.
      if (e.code === 'UPLOAD_BUSY' && busyRetries < MAX_BUSY_RETRIES) {
        busyRetries++;
        await new Promise((r) => setTimeout(r, 2000 * busyRetries));
        continue;
      }
      throw e;
    }
  }
}

const MAX_BUSY_RETRIES = 3;
