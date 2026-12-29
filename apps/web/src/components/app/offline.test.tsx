/** The app while offline and back (Phase 6 M3): real providers, connectivity and API client. */
import { useQuery } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nav, router } from '@/test/render';
import { detail } from '@/test/documents';
import { json, problem, type MockCall } from '@/test/fetch-mock';
import {
  ME,
  mockApi,
  renderApp,
  routes,
  session,
  workspace,
  workspaceRoutes,
} from '@/test/workspace';
import { DocumentView } from '@/components/documents/document-view';
import { ServerButton } from '@/components/ui/server-action';
import { api } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/auth-context';
import { broadcast } from '@/lib/auth/session';
import { clearAccessToken } from '@/lib/auth/token-store';
import { reportUnreachable } from '@/lib/net/connectivity';
import { ConnectionBanner } from './connection-banner';
import { OfflineLinks } from './offline-links';

vi.mock('@/components/editor/document-editor', () => ({
  default: () => <textarea aria-label="Page content" />,
}));

let network = true;
const go = (online: boolean) =>
  act(() => {
    network = online;
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
  });
const banner = () => screen.queryByText('Offline: not verified.');
const paths = (calls: MockCall[]) => calls.map((c) => new URL(c.url, 'http://x').pathname);

beforeEach(() => {
  network = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => network);
  vi.stubGlobal('indexedDB', new IDBFactory());
  clearAccessToken();
  router.replace.mockReset();
  nav.pathname = '/w/acme/d/d-1';
  nav.routeParams = { slug: 'acme' };
});

describe('actions that need the server', () => {
  it('are explained and do nothing offline, and return once access is confirmed', async () => {
    let refresh = () => Promise.resolve(json(200, session));
    const act1 = vi.fn();
    const calls = mockApi((url) => (url.pathname === '/api/v1/health' ? json(200, {}) : undefined));
    const real = fetch;
    vi.stubGlobal('fetch', (u: string, i: RequestInit) =>
      u.endsWith('/auth/refresh') ? refresh() : real(u, i),
    );
    renderApp(
      <>
        <ConnectionBanner />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            act1();
          }}
        >
          <input aria-label="Email" />
          <ServerButton type="submit">Invite</ServerButton>
        </form>
      </>,
    );
    const button = await screen.findByRole('button', { name: 'Invite' });
    expect(banner()).toBeNull();

    go(false);
    expect(banner()).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/unavailable, until you are back online/);
    const ue = userEvent.setup();
    await ue.click(button);
    await ue.type(screen.getByLabelText('Email'), 'x@example.com{Enter}');
    expect(act1).not.toHaveBeenCalled();
    expect(calls).toEqual([]);

    let confirm!: () => void;
    refresh = () => new Promise((r) => (confirm = () => r(json(200, session))));
    go(true);
    expect(await screen.findByText(/checking your access/)).toBeInTheDocument();
    await waitFor(() => expect(confirm).toBeDefined());
    expect(button).toHaveAttribute('aria-disabled', 'true'); // network back is not enough
    await act(async () => confirm());
    await waitFor(() => expect(banner()).toBeNull());
    await ue.click(button);
    expect(act1).toHaveBeenCalledTimes(1);
  });
});

describe('an open page', () => {
  const docRoute = (state: { down: boolean }) =>
    mockApi(
      routes(workspaceRoutes(workspace('EDITOR')), (url) => {
        if (url.pathname === '/api/v1/health')
          return state.down ? Promise.reject(new TypeError('down')) : json(200, {});
        if (url.pathname.endsWith('/documents/d-1'))
          return state.down
            ? Promise.reject(new TypeError('down'))
            : json(200, detail({ id: 'd-1', title: 'Rights', access: 'EDIT' }));
        if (url.pathname.endsWith('/visits')) return new Response(null, { status: 204 });
        return undefined;
      }),
    );

  it('stays open, editor included, when the server can’t be reached', async () => {
    const state = { down: false };
    docRoute(state);
    const { client } = renderApp(<DocumentView documentId="d-1" />, { slug: 'acme' });
    const editor = await screen.findByLabelText('Page content');
    fireEvent.change(editor, { target: { value: 'still here' } });
    state.down = true;
    await act(() => client.refetchQueries({ queryKey: ['documents'] }));
    expect(screen.getByLabelText('Page content')).toBe(editor); // never unmounted
    expect(editor).toHaveValue('still here');
    expect(screen.getByRole('button', { name: /Share/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByLabelText('Page title')).toHaveAttribute('readonly');
  });

  it('links to routes this tab never opened are stopped offline, others are not', async () => {
    docRoute({ down: false });
    const opened = '/w/acme/d/d-1'; // the current route (see beforeEach)
    const neverOpened = '/w/acme/members';
    const followed = vi.fn((e: MouseEvent) => e.preventDefault());
    renderApp(
      <>
        <OfflineLinks />
        <a href={opened}>Here</a>
        <a href={neverOpened}>Members</a>
      </>,
    );
    const members = await screen.findByText('Members');
    document.body.addEventListener('click', followed);
    fireEvent.click(members);
    expect(followed).toHaveBeenCalledTimes(1);
    go(false);
    fireEvent.click(members);
    expect(followed).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Not available offline')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Here'));
    expect(followed).toHaveBeenCalledTimes(2);
    document.body.removeEventListener('click', followed);
  });
});

describe('the session ends', () => {
  it('while offline: the app locks in place, and opens sign-in only once back online', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockApi((url) => (url.pathname === '/api/v1/health' ? json(200, {}) : undefined));
    renderApp(<p>private page</p>);
    await screen.findByText('private page');
    go(false);
    expect(screen.getByText('private page')).toBeInTheDocument();
    document.cookie = 'ss_csrf=; Max-Age=0; path=/'; // the session cookies expire
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.queryByText('private page')).toBeNull();
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled(); // the sign-in page can't load yet
    go(true);
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        '/login?notice=expired&next=%2Fw%2Facme%2Fd%2Fd-1',
      ),
    );
    vi.useRealTimers();
  });

  it('found revoked on reconnecting: locked, never shown as verified', async () => {
    let revoked = false;
    const calls = mockApi((url) => (url.pathname === '/api/v1/health' ? json(200, {}) : undefined));
    const real = fetch;
    vi.stubGlobal('fetch', (u: string, i: RequestInit) =>
      revoked && u.endsWith('/auth/refresh')
        ? Promise.resolve(problem(401, 'INVALID_REFRESH_TOKEN'))
        : real(u, i),
    );
    renderApp(<p>private page</p>);
    await screen.findByText('private page');
    go(false);
    revoked = true;
    go(true);
    await waitFor(() => expect(screen.queryByText('private page')).toBeNull());
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(expect.stringContaining('notice=expired')),
    );
    expect(paths(calls)).not.toContain('/api/v1/me');
  });
});

describe('another account signs in in this browser', () => {
  it('this tab stops at once, with nothing of its user left in the cache, late answers included', async () => {
    let answer!: (r: Response) => void;
    mockApi((url) => {
      if (url.pathname === '/api/v1/fast') return json(200, { text: 'cached secret' });
      if (url.pathname === '/api/v1/slow') return new Promise<Response>((r) => (answer = r));
      return undefined;
    });
    function Page() {
      const { user } = useAuth();
      const fast = useQuery({
        queryKey: ['fast'],
        queryFn: () => api<{ text: string }>('/api/v1/fast'),
      });
      useQuery({ queryKey: ['slow'], queryFn: () => api('/api/v1/slow') });
      return (
        <p>
          {user?.fullName}: {fast.data?.text}
        </p>
      );
    }
    const { client } = renderApp(<Page />);
    await screen.findByText(`${ME.fullName}: cached secret`);
    act(() => broadcast({ type: 'login', userId: 'someone-else' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?notice=switched'));
    expect(screen.queryByText(/cached secret/)).toBeNull();
    await act(async () => answer(json(200, { text: 'late secret' })));
    const cached = client
      .getQueryCache()
      .getAll()
      .map((q) => q.state.data);
    expect(cached.every((d) => d === undefined)).toBe(true);
  });

  it('the cache is empty the moment the session ends, before anything renders again', async () => {
    mockApi((url) => (url.pathname === '/api/v1/fast' ? json(200, { text: 'secret' }) : undefined));
    function Page() {
      const q = useQuery({
        queryKey: ['fast'],
        queryFn: () => api<{ text: string }>('/api/v1/fast'),
      });
      return <p>{q.data?.text}</p>;
    }
    const { client } = renderApp(<Page />);
    await screen.findByText('secret');
    act(() => {
      clearAccessToken('switched');
      expect(client.getQueryData(['fast'])).toBeUndefined(); // still inside the same tick
    });
  });

  it('the same account signing in elsewhere changes nothing here', async () => {
    mockApi(() => undefined);
    renderApp(<p>private page</p>);
    await screen.findByText('private page');
    act(() => broadcast({ type: 'login', userId: ME.id }));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText('private page')).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('a server that is merely down does not end the session', async () => {
    mockApi((url) =>
      url.pathname === '/api/v1/health' ? Promise.reject(new TypeError('x')) : undefined,
    );
    renderApp(<p>private page</p>);
    await screen.findByText('private page');
    act(() => reportUnreachable());
    await new Promise((r) => setTimeout(r, 1_200));
    expect(screen.getByText('private page')).toBeInTheDocument();
  });
});
