import { ApiError } from '../api/errors';
import { documentErrorMessage } from '../documents/errors';

const MESSAGES: Record<string, string> = {
  UNSUPPORTED_FILE_TYPE: 'Only PNG, JPEG and WebP images and PDF files can be attached.',
  INVALID_FILE: "This file's contents don't match its type, or it is damaged.",
  UPLOAD_INCOMPLETE: "The file didn't finish uploading. Try again.",
  UPLOAD_NOT_FOUND: 'The upload expired. Try again.',
  TOO_MANY_ATTACHMENTS: 'This page has as many files as it can hold.',
  ATTACHMENT_NOT_FOUND: 'This file was deleted, or you no longer have access to it.',
  STORAGE_UNAVAILABLE: "File storage isn't reachable right now. Try again in a moment.",
  UPLOAD_BUSY: 'Lots of files are being checked right now. Try again in a moment.',
};

/** Friendly text for attachment errors; the server's own message where it is specific. */
export function attachmentErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    // Size, quota and validation messages name the limit or the reason: keep them.
    if (['FILE_TOO_LARGE', 'QUOTA_EXCEEDED', 'INVALID_FILE'].includes(err.code) && err.message) {
      return err.message;
    }
    const m = MESSAGES[err.code];
    if (m) return m;
    return documentErrorMessage(err);
  }
  if (err instanceof UploadError) return err.message;
  if (err instanceof Error && err.message.startsWith('Upload failed')) {
    return "The file couldn't be sent to storage. Check your connection and try again.";
  }
  return documentErrorMessage(err);
}

/** A problem found before anything was sent. */
export class UploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadError';
  }
}
