'use client';

import type { AuthResponse, LoginInput, UserSummary } from '@syncspace/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import { localData } from '../local/local-data';
import { clearPendingEmail } from '../pending-email';
import { broadcast, logout as endSession, refreshSession, subscribe } from './session';
import { getAccessToken, onAccessTokenChange, setAccessToken } from './token-store';

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous' | 'error';
/** Why an authenticated session ended (null: never signed in during this page's life). */
export type EndReason = 'logout' | 'expired' | null;

interface AuthContextValue {
  status: AuthStatus;
  user: UserSummary | null;
  endReason: EndReason;
  login: (input: LoginInput) => Promise<UserSummary>;
  /**
   * Signs out. This user's local copies are deleted; when they hold changes the server has not
   * acknowledged, only if `discardUnsynced` (the user confirmed): otherwise they are kept,
   * closed, for this user's next sign-in.
   */
  logout: (opts?: { discardUnsynced?: boolean }) => Promise<void>;
  /** Re-attempts session restore after a network/server error. */
  retry: () => void;
  /** Updates the cached user after profile edits. */
  setUser: (u: UserSummary) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Refresh this long before the access token expires. */
const REFRESH_AHEAD_MS = 60_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<UserSummary | null>(null);
  const [endReason, setEndReason] = useState<EndReason>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Set synchronously when a session starts/ends (an effect-updated ref would lag a render). */
  const hadSession = useRef(false);
  /** The signed-in user, readable by sign-out without re-creating callbacks. */
  const userRef = useRef<UserSummary | null>(null);
  userRef.current = user;

  const apply = useCallback((res: AuthResponse | null) => {
    hadSession.current = res !== null;
    localData.setSignedIn(res?.user.id ?? null); // before anything of this user renders
    setUser(res?.user ?? null);
    setStatus(res ? 'authenticated' : 'anonymous');
  }, []);

  const restore = useCallback(() => {
    setStatus((s) => (s === 'authenticated' ? s : 'loading'));
    refreshSession().then(apply, () => setStatus((s) => (s === 'authenticated' ? s : 'error')));
  }, [apply]);

  // Page load / reload: the access token is gone, the HttpOnly refresh cookie is not.
  useEffect(() => {
    restore();
  }, [restore]);

  // Keep the token fresh while the app is open; drop to anonymous if it is cleared.
  useEffect(
    () =>
      onAccessTokenChange((t) => {
        clearTimeout(timer.current);
        if (!t) {
          // Whatever ended the session, this tab stops using the local store now.
          localData.setSignedIn(null);
          localData.close();
          // Lost the session without an explicit sign-out (revoked, expired, reuse detected…).
          if (hadSession.current) setEndReason((r) => r ?? 'expired');
          hadSession.current = false;
          setStatus('anonymous');
          setUser(null);
          return;
        }
        const delay = Math.max(5_000, t.expiresAt - Date.now() - REFRESH_AHEAD_MS);
        timer.current = setTimeout(() => {
          refreshSession().catch(() => {
            /* transient: the next API call retries */
          });
        }, delay);
      }),
    [],
  );

  // Other tabs: follow sign-in / sign-out.
  useEffect(
    () =>
      subscribe((m) => {
        if (m.type === 'logout') {
          localData.setSignedIn(null);
          localData.close(); // the signing-out tab deletes it; this one lets go at once
          setEndReason('logout');
          setUser(null);
          setStatus('anonymous');
        } else if (m.type === 'login' && !getAccessToken()) {
          restore();
        }
      }),
    [restore],
  );

  useEffect(() => () => clearTimeout(timer.current), []);

  // Local stores follow the signed-in user: another user's store is closed before anything of
  // the new user's runs, and stores that must go (decision 6.5) are swept once per sign-in.
  const userId = status === 'authenticated' ? (user?.id ?? null) : null;
  useEffect(() => {
    localData.setSignedIn(userId); // already set where the session changed; idempotent
    if (localData.currentUserId !== null && localData.currentUserId !== userId) localData.close();
    if (userId) void localData.sweep(userId);
  }, [userId]);

  const login = useCallback(async (input: LoginInput) => {
    const res = await api<AuthResponse>('/api/v1/auth/login', { body: input, auth: false });
    setEndReason(null);
    hadSession.current = true;
    clearPendingEmail();
    localData.setSignedIn(res.user.id);
    setAccessToken(res.accessToken, res.expiresAt);
    setUser(res.user);
    setStatus('authenticated');
    broadcast({ type: 'login' });
    return res.user;
  }, []);

  const logout = useCallback(async (opts?: { discardUnsynced?: boolean }) => {
    const signedOut = userRef.current?.id;
    setEndReason('logout'); // before the token is cleared, so this isn't reported as "expired"
    localData.setSignedIn(null);
    localData.close(); // no local writes from this tab from here on
    try {
      await endSession();
    } finally {
      if (signedOut) {
        await localData.signOut(signedOut, { discardUnsynced: opts?.discardUnsynced ?? false });
      }
      setUser(null);
      setStatus('anonymous');
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ status, user, endReason, login, logout, retry: restore, setUser }),
    [status, user, endReason, login, logout, restore],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
