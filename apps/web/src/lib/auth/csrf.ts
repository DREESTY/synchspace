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

/**
 * Removes the readable cookie from this browser, so no tab can restore the session: used when a
 * sign-out could not reach the server, which normally clears both cookies. The HttpOnly refresh
 * cookie can't be removed from here, but refreshing needs this one too.
 */
export function dropCsrfCookie(): void {
  if (typeof document === 'undefined') return;
  document.cookie = `${CSRF_COOKIE}=; Max-Age=0; path=/`;
  if (csrfToken() !== null) document.cookie = `${CSRF_COOKIE}=; Max-Age=0; path=/; Secure`;
}
