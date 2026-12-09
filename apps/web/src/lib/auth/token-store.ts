/**
 * The access token lives only in this module's memory: never in localStorage, sessionStorage
 * or a readable cookie, so injected scripts can't harvest it from storage and it disappears
 * with the tab. A page reload restores it through the HttpOnly refresh cookie.
 */
export interface AccessToken {
  token: string;
  expiresAt: number; // epoch ms
}

let current: AccessToken | null = null;
const listeners = new Set<(t: AccessToken | null) => void>();

export function getAccessToken(): AccessToken | null {
  return current;
}

export function setAccessToken(token: string, expiresAtIso: string): void {
  current = { token, expiresAt: Date.parse(expiresAtIso) };
  listeners.forEach((l) => l(current));
}

export function clearAccessToken(): void {
  if (current === null) return;
  current = null;
  listeners.forEach((l) => l(null));
}

export function onAccessTokenChange(listener: (t: AccessToken | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True if the token is missing or expires within `skewMs`. */
export function isExpiring(t: AccessToken | null, skewMs = 30_000, now = Date.now()): boolean {
  return t === null || t.expiresAt - skewMs <= now;
}
