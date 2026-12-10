/**
 * The invitation token survives the sign-in detour in sessionStorage (this tab only, cleared
 * once used), never in a URL where it would reach server logs. Same lifetime model as the
 * pending-email hint.
 */
const KEY = 'syncspace:invite-token';
const TOKEN = /^[A-Za-z0-9_-]{20,128}$/;

export function stashInviteToken(token: string): void {
  try {
    sessionStorage.setItem(KEY, token);
  } catch {
    /* storage unavailable: the user can reopen the email link after signing in */
  }
}

export function readInviteToken(): string | null {
  try {
    const t = sessionStorage.getItem(KEY);
    return t && TOKEN.test(t) ? t : null;
  } catch {
    return null;
  }
}

export function clearInviteToken(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
