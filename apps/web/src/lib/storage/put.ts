/** A presigned upload as the backend hands it out (avatars and attachments alike). */
export interface PresignedPut {
  url: string;
  method?: string;
  headers?: Record<string, string>;
}

/**
 * Uploads to the presigned URL with progress (fetch has no upload progress). The URL points at
 * object storage directly; the signed Content-Type/Length headers must be sent as given.
 */
export function putWithProgress(
  upload: PresignedPut,
  file: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method || 'PUT', upload.url);
    for (const [k, v] of Object.entries(upload.headers ?? {})) {
      // Browsers set Content-Length themselves and refuse to let scripts set it.
      if (k.toLowerCase() !== 'content-length') xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed (${xhr.status})`));
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}
