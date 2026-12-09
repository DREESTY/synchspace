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
  logout: () => Promise<void>;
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

  const apply = useCallback((res: AuthResponse | null) => {
    hadSession.current = res !== null;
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

  const login = useCallback(async (input: LoginInput) => {
    const res = await api<AuthResponse>('/api/v1/auth/login', { body: input, auth: false });
    setEndReason(null);
    hadSession.current = true;
    clearPendingEmail();
    setAccessToken(res.accessToken, res.expiresAt);
    setUser(res.user);
    setStatus('authenticated');
    broadcast({ type: 'login' });
    return res.user;
  }, []);

  const logout = useCallback(async () => {
    setEndReason('logout'); // before the token is cleared, so this isn't reported as "expired"
    await endSession();
    setUser(null);
    setStatus('anonymous');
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
