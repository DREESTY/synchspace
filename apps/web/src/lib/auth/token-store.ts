/**
 * The access token lives only in this module's memory: never in localStorage, sessionStorage
 * or a readable cookie, so injected scripts can't harvest it from storage and it disappears
 * with the tab. A page reload restores it through the HttpOnly refresh cookie.
 *
 * It is bound to the user it was issued for (Phase 6 M3). Cookies are shared by every tab, so a
 * refresh can answer with another account's token; the binding is what stops this tab from
 * carrying on as one user with another user's token.
 */
export interface AccessToken {
  token: string;
  expiresAt: number; // epoch ms
  /** Whose token it is (null: not known, only in tests that don't care). */
  userId: string | null;
}

/** Why the token went away: `switched` when another account signed in in this browser. */
export type TokenLoss = 'switched';
type Listener = (t: AccessToken | null, loss?: TokenLoss) => void;

let current: AccessToken | null = null;
let epoch = 0;
const listeners = new Set<Listener>();

export function getAccessToken(): AccessToken | null {
  return current;
}

/**
 * Changes whenever a session starts, ends or changes user (not when a token is renewed). Work
 * that began in one epoch must not be applied in another: see `api()` and `refreshSession()`.
 */
export function sessionEpoch(): number {
  return epoch;
}

/** Without `userId` it is a renewal for the user already signed in. */
export function setAccessToken(
  token: string,
  expiresAtIso: string,
  userId: string | null = current?.userId ?? null,
): void {
  if (!current || current.userId !== userId) epoch++;
  current = { token, expiresAt: Date.parse(expiresAtIso), userId };
  listeners.forEach((l) => l(current));
}

export function clearAccessToken(loss?: TokenLoss): void {
  epoch++;
  if (current === null) return;
  current = null;
  listeners.forEach((l) => l(null, loss));
}

export function onAccessTokenChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True if the token is missing or expires within `skewMs`. */
export function isExpiring(t: AccessToken | null, skewMs = 30_000, now = Date.now()): boolean {
  return t === null || t.expiresAt - skewMs <= now;
}
