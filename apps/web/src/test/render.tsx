import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { AuthProvider } from '@/lib/auth/auth-context';

export const router = {
  replace: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
};
export const nav = {
  params: new URLSearchParams(),
  pathname: '/',
  routeParams: {} as Record<string, string>,
};

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => nav.params,
  usePathname: () => nav.pathname,
  useParams: () => nav.routeParams,
  redirect: vi.fn(),
}));

export function renderWithAuth(ui: ReactElement) {
  return render(<AuthProvider>{ui}</AuthProvider>);
}
