/**
 * What may be attached, as the browser sees it. Only a convenience: the server decides from the
 * file's bytes (a renamed file is refused there), and the limit comes from the server too.
 */

export const ACCEPTED_TYPES = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
} as const;

export type AcceptedType = keyof typeof ACCEPTED_TYPES;

/** For `<input type=file accept>`. */
export const ACCEPT_ATTRIBUTE =
  '.png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf';

/** The declared type: the browser's, else from the extension; null when not allowed (e.g. SVG). */
export function acceptedTypeOf(file: { name: string; type: string }): AcceptedType | null {
  const declared = file.type.toLowerCase();
  if (declared in ACCEPTED_TYPES) return declared as AcceptedType;
  if (declared) return null; // a known type we don't take (image/svg+xml, text/html, image/gif…)
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  for (const [type, exts] of Object.entries(ACCEPTED_TYPES)) {
    if ((exts as readonly string[]).includes(ext)) return type as AcceptedType;
  }
  return null;
}

export const isImageType = (t: string) => t.startsWith('image/');

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
