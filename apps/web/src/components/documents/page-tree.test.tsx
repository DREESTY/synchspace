import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { page, summary } from '@/test/documents';
import { json, problem } from '@/test/fetch-mock';
import { nav, router } from '@/test/render';
import { body, method, mockApi, renderApp, workspace } from '@/test/workspace';
import type { DocumentSummary, Role } from '@/lib/api/types';
import { PageTree } from './page-tree';

const ROOT = [
  summary({ id: 'a', title: 'Alpha', hasChildren: true }),
  summary({ id: 'b', title: 'Beta', version: 7 }),
  summary({ id: 'c', title: 'Gamma', visibility: 'PRIVATE' }),
];
const KIDS = [
  summary({ id: 'a1', title: 'Alpha one', parentId: 'a' }),
  summary({ id: 'a2', title: 'Alpha two', parentId: 'a' }),
];

function setup(
  opts: {
    role?: Role;
    root?: DocumentSummary[];
    move?: (url: URL, init: RequestInit) => Response | Promise<Response>;
    /** Lists stop answering (a slow refetch) once this returns true. */
    holdLists?: () => boolean;
  } = {},
) {
  const calls = mockApi((url, init) => {
    if (
      url.pathname === '/api/v1/workspaces/ws-1/documents' &&
      method({ url: '', init }) === 'GET'
    ) {
      if (opts.holdLists?.()) return new Promise<Response>(() => {});
      const parent = url.searchParams.get('parentId');
      if (!parent) return json(200, page(opts.root ?? ROOT));
      if (parent === 'a') return json(200, page(KIDS));
      return json(200, page([]));
    }
    if (url.pathname.endsWith('/move') && opts.move) return opts.move(url, init);
    return undefined;
  });
  renderApp(<PageTree ws={workspace(opts.role ?? 'OWNER')} />);
  return calls;
}

const tree = () => screen.findByRole('tree', { name: 'Pages' });
const items = () => screen.getAllByRole('treeitem').map((i) => i.getAttribute('aria-label'));
const childRequests = (calls: { url: string }[]) =>
  calls
    .filter((c) => c.url.includes('parentId='))
    .map((c) => new URL(c.url, 'http://x').searchParams.get('parentId'));

describe('PageTree', () => {
  beforeEach(() => {
    nav.pathname = '/w/acme/documents';
    router.push.mockReset();
  });

  it('loads a level only when it is opened, and marks private pages', async () => {
    const calls = setup();
    await tree();
    expect(items()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(childRequests(calls)).toEqual([]);
    const alpha = screen.getByRole('treeitem', { name: 'Alpha' });
    expect(alpha).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('treeitem', { name: 'Beta' })).not.toHaveAttribute('aria-expanded');
    expect(
      within(screen.getByRole('treeitem', { name: 'Gamma' })).getByRole('img', { name: 'Private' }),
    ).toBeInTheDocument();

    alpha.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(await screen.findByRole('treeitem', { name: 'Alpha one' })).toHaveAttribute(
      'aria-level',
      '2',
    );
    expect(alpha).toHaveAttribute('aria-expanded', 'true');
    expect(childRequests(calls)).toEqual(['a']);
  });

  it('follows the tree keyboard pattern: one tab stop, arrows, Home/End, Enter opens', async () => {
    setup();
    await tree();
    const alpha = screen.getByRole('treeitem', { name: 'Alpha' });
    expect(alpha).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('treeitem', { name: 'Beta' })).toHaveAttribute('tabindex', '-1');

    await userEvent.tab(); // "New page"
    await userEvent.tab(); // the tree: one stop, on its current item
    expect(alpha).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('treeitem', { name: 'Beta' })).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('treeitem', { name: 'Gamma' })).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(alpha).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}'); // open
    await screen.findByRole('treeitem', { name: 'Alpha one' });
    await userEvent.keyboard('{ArrowRight}'); // into the first child
    expect(screen.getByRole('treeitem', { name: 'Alpha one' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('treeitem', { name: 'Alpha two' })).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}'); // up to the parent
    expect(alpha).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}'); // close
    expect(alpha).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('treeitem', { name: 'Alpha one' })).not.toBeInTheDocument();

    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(router.push).toHaveBeenCalledWith('/w/acme/d/b');
  });

  it('moves a page at once and undoes it when the server refuses', async () => {
    let answer!: (r: Response) => void;
    const calls = setup({ move: () => new Promise<Response>((r) => (answer = r)) });
    await tree();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Beta' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));

    // Shown before the server answers.
    await waitFor(() => expect(items()).toEqual(['Beta', 'Alpha', 'Gamma']));
    const move = calls.find((c) => c.url.endsWith('/documents/b/move'))!;
    expect(body(move)).toEqual({ beforeId: 'a', version: 7 });

    answer(problem(409, 'VERSION_CONFLICT'));
    await waitFor(() => expect(items()).toEqual(['Alpha', 'Beta', 'Gamma']));
    expect(await screen.findByText("Couldn't move the page")).toBeInTheDocument();
    expect(screen.getByText(/Someone else changed this page just now/)).toBeInTheDocument();
  });

  it('keeps a successful move', async () => {
    let moved = false;
    const root = [...ROOT];
    setup({
      move: () => {
        moved = true;
        root.splice(1, 1); // the server's order from now on
        root.push(ROOT[1]!);
        return json(200, { id: 'b' });
      },
      root,
    });
    await tree();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Beta' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move down' }));
    await waitFor(() => expect(moved).toBe(true));
    await waitFor(() => expect(items()).toEqual(['Alpha', 'Gamma', 'Beta']));
  });

  it('a second move right after the first sends the version the first one returned', async () => {
    const versions: unknown[] = [];
    setup({
      // The refetch after the first move hasn't landed when the second one starts.
      holdLists: () => versions.length > 0,
      move: (_url, init) => {
        const v = (JSON.parse(init.body as string) as { version: number }).version;
        versions.push(v);
        return json(200, { id: 'b', version: v + 1 });
      },
    });
    await tree();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Beta' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await waitFor(() => expect(versions).toEqual([7]));
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Beta' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move down' }));
    await waitFor(() => expect(versions).toEqual([7, 8]));
  });

  it('offers only what the API allows: viewers create nothing, read-only pages have no edit actions', async () => {
    setup({
      role: 'VIEWER',
      root: [summary({ id: 'v', title: 'Read only', access: 'VIEW', ownerId: 'someone' })],
    });
    await tree();
    expect(screen.queryByRole('button', { name: 'New page' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Read only' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((m) => m.textContent),
    ).toEqual(['Share']);
  });

  it('editors get edit actions, and trash only on their own pages', async () => {
    setup({
      role: 'EDITOR',
      root: [
        summary({ id: 'm', title: 'Mine', access: 'MANAGE', ownerId: 'user-me' }),
        summary({ id: 'o', title: 'Theirs', access: 'EDIT', ownerId: 'someone' }),
      ],
    });
    await tree();
    expect(screen.getByRole('button', { name: 'New page' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Mine' }));
    expect(await screen.findByRole('menuitem', { name: 'Move to trash' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Theirs' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: 'Move to trash' })).not.toBeInTheDocument();
  });

  it('marks the open page and opens the way to it', async () => {
    nav.pathname = '/w/acme/d/a2';
    mockApi((url) => {
      if (url.pathname === '/api/v1/workspaces/ws-1/documents/a2')
        return json(200, {
          id: 'a2',
          title: 'Alpha two',
          path: [
            { id: 'a', title: 'Alpha' },
            { id: 'a2', title: 'Alpha two' },
          ],
        });
      if (url.pathname === '/api/v1/workspaces/ws-1/documents') {
        const parent = url.searchParams.get('parentId');
        return json(200, page(parent === 'a' ? KIDS : parent ? [] : ROOT));
      }
      return undefined;
    });
    renderApp(<PageTree ws={workspace('OWNER')} />);
    const current = await screen.findByRole('treeitem', { name: 'Alpha two' });
    expect(current).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('treeitem', { name: 'Alpha' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});
