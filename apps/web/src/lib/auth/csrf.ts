export const CSRF_COOKIE = 'ss_csrf';

export function readCookie(
  name: string,
  cookieString: string = typeof document === 'undefined' ? '' : document.cookie,
): string | null {
  for (const part of cookieString.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** The double-submit CSRF token; present only while a session cookie exists. */
export function csrfToken(): string | null {
  return readCookie(CSRF_COOKIE);
}
