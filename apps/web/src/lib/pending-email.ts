/**
 * The address a verification link was just sent to, kept in sessionStorage (this tab only)
 * so the "check your email" page can show it without putting it in the URL.
 */
const KEY = 'syncspace:pending-email';

export function rememberPendingEmail(email: string): void {
  try {
    sessionStorage.setItem(KEY, email);
  } catch {
    /* storage unavailable: page falls back to generic text */
  }
}

export function readPendingEmail(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function clearPendingEmail(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
