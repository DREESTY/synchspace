import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, problem } from '@/test/fetch-mock';
import { body, method, mockApi } from '@/test/workspace';
import { ApiError } from '../api/errors';
import { clearAccessToken, setAccessToken } from '../auth/token-store';
import { attachmentErrorMessage, UploadError } from './errors';
import { acceptedTypeOf, formatBytes } from './files';
import { uploadAttachment } from './upload';

describe('acceptedTypeOf', () => {
  it.each([
    [{ name: 'a.png', type: 'image/png' }, 'image/png'],
    [{ name: 'a.JPG', type: 'image/jpeg' }, 'image/jpeg'],
    [{ name: 'a.webp', type: 'image/webp' }, 'image/webp'],
    [{ name: 'a.pdf', type: 'application/pdf' }, 'application/pdf'],
    // No type from the browser: the extension decides (the server still checks the bytes).
    [{ name: 'scan.PDF', type: '' }, 'application/pdf'],
    [{ name: 'photo.jpeg', type: '' }, 'image/jpeg'],
    // Types we never take, whatever the name says.
    [{ name: 'logo.svg', type: 'image/svg+xml' }, null],
    [{ name: 'evil.png', type: 'image/svg+xml' }, null],
    [{ name: 'page.html', type: 'text/html' }, null],
    [{ name: 'anim.gif', type: 'image/gif' }, null],
    [{ name: 'x.svg', type: '' }, null],
    [{ name: 'noext', type: '' }, null],
  ])('%o → %s', (file, expected) => {
    expect(acceptedTypeOf(file)).toBe(expected);
  });

  it('formats sizes', () => {
    expect(formatBytes(598)).toBe('598 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB');
    expect(formatBytes(1536 * 1024)).toBe('1.5 MB');
    expect(formatBytes(1024 ** 3)).toBe('1.0 GB');
  });
});

/** A fake XMLHttpRequest: records the PUT, reports progress, answers with `status`. */
class FakeXhr {
  static last: FakeXhr | null = null;
  static status = 200;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sent: unknown = null;
  status = 0;
  upload: {
    onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(m: string, u: string) {
    this.method = m;
    this.url = u;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  send(b: unknown) {
    FakeXhr.last = this;
    this.sent = b;
    queueMicrotask(() => {
      this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
      this.status = FakeXhr.status;
      if (this.status === 0) this.onerror?.();
      else this.onload?.();
    });
  }
  abort() {
    this.onabort?.();
  }
}

const WS = 'ws-1';
const DOC = 'd-1';
const BASE = `/api/v1/workspaces/${WS}/documents/${DOC}/attachments`;
const TICKET = {
  uploadId: 'u-1',
  url: 'http://storage.test/bucket/ws/ws-1/att/k?X-Amz-Signature=s',
  method: 'PUT',
  headers: { 'Content-Type': 'image/png', 'Content-Length': '10' },
  expiresAt: '2026-01-01T00:00:00Z',
  maxBytes: 100,
};
const VIEW = {
  id: 'a-1',
  documentId: DOC,
  filename: 'cat.png',
  mimeType: 'image/png',
  kind: 'IMAGE',
  sizeBytes: 10,
  width: 2,
  height: 2,
  createdAt: '2026-01-01T00:00:00Z',
};

describe('uploadAttachment', () => {
  beforeEach(() => {
    FakeXhr.last = null;
    FakeXhr.status = 200;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });
  afterEach(() => vi.unstubAllGlobals());

  const png = () => new File([new Uint8Array(10)], 'cat.png', { type: 'image/png' });

  it('asks for a ticket, PUTs the bytes to storage with the signed headers, then confirms', async () => {
    const calls = mockApi((url, init) => {
      const m = method({ url: '', init });
      if (url.pathname === `${BASE}/uploads` && m === 'POST') return json(200, TICKET);
      if (url.pathname === `${BASE}/uploads/u-1/confirm` && m === 'POST') return json(201, VIEW);
    });
    const progress: number[] = [];
    const att = await uploadAttachment(WS, DOC, png(), { onProgress: (f) => progress.push(f) });
    expect(att).toEqual(VIEW);
    const start = calls.find((c) => c.url.endsWith('/uploads'))!;
    expect(body(start)).toEqual({ filename: 'cat.png', contentType: 'image/png', size: 10 });
    const xhr = FakeXhr.last!;
    expect(xhr.method).toBe('PUT');
    expect(xhr.url).toBe(TICKET.url);
    // The browser sets Content-Length itself; the signed Content-Type is sent as given.
    expect(xhr.headers).toEqual({ 'Content-Type': 'image/png' });
    expect(progress).toEqual([0.5]);
    // No credentials or API token ever go to storage: the PUT is a plain XHR to the signed URL.
    expect(Object.keys(xhr.headers)).not.toContain('Authorization');
  });

  it('refuses an unsupported file before sending anything', async () => {
    const calls = mockApi(() => undefined);
    await expect(
      uploadAttachment(WS, DOC, new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' })),
    ).rejects.toBeInstanceOf(UploadError);
    expect(calls.filter((c) => c.url.includes('/attachments'))).toEqual([]);
    expect(FakeXhr.last).toBeNull();
  });

  it('sends no bytes when the server refuses the start (e.g. quota, permission)', async () => {
    mockApi((url) =>
      url.pathname.endsWith('/uploads')
        ? problem(413, 'QUOTA_EXCEEDED', 'This workspace has used its 1 GB of file storage.')
        : undefined,
    );
    const err = await uploadAttachment(WS, DOC, png()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(attachmentErrorMessage(err)).toBe('This workspace has used its 1 GB of file storage.');
    expect(FakeXhr.last).toBeNull();
  });

  it('does not confirm when storage refuses the bytes', async () => {
    FakeXhr.status = 403;
    const calls = mockApi((url) =>
      url.pathname.endsWith('/uploads') ? json(200, TICKET) : undefined,
    );
    const err = await uploadAttachment(WS, DOC, png()).catch((e: unknown) => e);
    expect(attachmentErrorMessage(err)).toMatch(/couldn't be sent to storage/);
    expect(calls.some((c) => c.url.includes('/confirm'))).toBe(false);
  });

  it('retries the confirm once when storage was not ready yet', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let confirms = 0;
    mockApi((url) => {
      if (url.pathname.endsWith('/uploads')) return json(200, TICKET);
      if (url.pathname.endsWith('/confirm')) {
        confirms++;
        return confirms === 1 ? problem(409, 'UPLOAD_INCOMPLETE') : json(201, VIEW);
      }
    });
    const p = uploadAttachment(WS, DOC, png());
    await vi.waitFor(() => expect(confirms).toBe(1));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toEqual(VIEW);
    expect(confirms).toBe(2);
    vi.useRealTimers();
  });

  it('waits and retries the confirm while the server is busy checking other files', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let confirms = 0;
    mockApi((url) => {
      if (url.pathname.endsWith('/uploads')) return json(200, TICKET);
      if (url.pathname.endsWith('/confirm')) {
        confirms++;
        return confirms <= 2 ? problem(503, 'UPLOAD_BUSY') : json(201, VIEW);
      }
    });
    const p = uploadAttachment(WS, DOC, png());
    await vi.waitFor(() => expect(confirms).toBe(1));
    await vi.advanceTimersByTimeAsync(2000);
    expect(confirms).toBe(2);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(p).resolves.toEqual(VIEW);
    expect(confirms).toBe(3);
    vi.useRealTimers();
  });

  it('is not confirmed as another user when the session changed during the transfer', async () => {
    const later = new Date(Date.now() + 900_000).toISOString();
    setAccessToken('at-a', later, 'a');
    const calls = mockApi((url) =>
      url.pathname.endsWith('/uploads') ? json(200, TICKET) : json(201, VIEW),
    );
    const onProgress = () => setAccessToken('at-b', later, 'b'); // someone else signs in
    await expect(uploadAttachment(WS, DOC, png(), { onProgress })).rejects.toMatchObject({
      code: 'SESSION_CHANGED',
    });
    expect(FakeXhr.last).not.toBeNull();
    expect(calls.some((c) => c.url.endsWith('/confirm'))).toBe(false);
    clearAccessToken();
  });

  it('gives up after a few busy answers and says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let confirms = 0;
    mockApi((url) => {
      if (url.pathname.endsWith('/uploads')) return json(200, TICKET);
      if (url.pathname.endsWith('/confirm')) {
        confirms++;
        return problem(503, 'UPLOAD_BUSY');
      }
    });
    const p = uploadAttachment(WS, DOC, png()).catch((e: unknown) => e);
    await vi.waitFor(() => expect(confirms).toBe(1));
    await vi.advanceTimersByTimeAsync(2000 + 4000 + 6000);
    const err = await p;
    expect(confirms).toBe(4);
    expect(attachmentErrorMessage(err)).toMatch(/being checked right now/);
    vi.useRealTimers();
  });

  it('reports a file the server found invalid with its reason', async () => {
    mockApi((url) => {
      if (url.pathname.endsWith('/uploads')) return json(200, TICKET);
      if (url.pathname.endsWith('/confirm')) {
        return problem(422, 'INVALID_FILE', "This file isn't a PNG, JPEG or WebP image or a PDF.");
      }
    });
    const err = await uploadAttachment(WS, DOC, png()).catch((e: unknown) => e);
    expect(attachmentErrorMessage(err)).toBe("This file isn't a PNG, JPEG or WebP image or a PDF.");
  });
});

describe('attachmentErrorMessage', () => {
  it.each([
    ['UNSUPPORTED_FILE_TYPE', /Only PNG, JPEG and WebP images and PDF/],
    ['TOO_MANY_ATTACHMENTS', /as many files as it can hold/],
    ['ATTACHMENT_NOT_FOUND', /deleted, or you no longer have access/],
    ['STORAGE_UNAVAILABLE', /isn't reachable right now/],
    ['UPLOAD_NOT_FOUND', /expired/],
  ])('%s', (code, text) => {
    expect(attachmentErrorMessage(new ApiError(400, code, 'raw server text'))).toMatch(text);
  });
});
