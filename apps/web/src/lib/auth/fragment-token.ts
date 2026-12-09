/**
 * Reads `#token=…` from the URL and immediately removes it from the address bar and history,
 * so the one-time token isn't left in history, bookmarks or screenshots. Fragments are never
 * sent to servers, which keeps the token out of access logs and Referer headers too.
 */
export function takeFragmentToken(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const token = params.get('token');
  if (token !== null) {
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    );
  }
  return token && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? token : token === null ? null : '';
}
