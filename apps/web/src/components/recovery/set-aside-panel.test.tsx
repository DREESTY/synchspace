/** The recovery panel in the app shell (Phase 6 M4), on fake-indexeddb. */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { json, problem } from '@/test/fetch-mock';
import { nav } from '@/test/render';
import { ME, mockApi, renderApp, routes, workspace, workspaceRoutes } from '@/test/workspace';
import { AppShell } from '@/components/app/app-shell';
import { clearAccessToken } from '@/lib/auth/token-store';
import { localData } from '@/lib/local/local-data';
import { LocalUserStore } from '@/lib/local/user-store';
import type { RefusalReason } from '@/lib/local/refused';

let factory: IDBFactory;
afterEach(() => void Reflect.deleteProperty(navigator, 'clipboard'));
beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  clearAccessToken();
  localData.close();
  document.cookie = 'ss_csrf=c; path=/';
  nav.pathname = '/w/acme/members';
  nav.routeParams = { slug: 'acme' };
});

const WS = workspace('EDITOR');
async function store(userId: string) {
  return (await LocalUserStore.open({ factory, userId, create: () => true }))!;
}
/** `userId` has unsaved text on a page, refused for `reason` (null: still waiting to be sent). */
async function edits(userId: string, docId: string, text: string, reason: RefusalReason | null) {
  const s = await store(userId);
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText(text)]);
  doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
  await s.appendUpdate(docId, WS.id, Y.encodeStateAsUpdate(doc), true, `Title ${docId}`);
  if (reason) await s.refuse(docId, { reason, workspaceId: WS.id });
  s.close();
}

function shell(page: (id: string) => Response = (id) => json(200, { id })) {
  const calls = mockApi(
    routes(
      (url) => {
        const m = /\/documents\/([^/]+)$/.exec(url.pathname);
        return m ? page(m[1]!) : undefined;
      },
      workspaceRoutes(WS),
      (url) => (url.pathname === '/api/v1/me/invitations' ? json(200, { items: [] }) : undefined),
      (url) => (url.pathname.endsWith('/documents') ? json(200, { items: [] }) : undefined),
    ),
  );
  renderApp(
    <AppShell>
      <p>page body</p>
    </AppShell>,
    { requireAuth: false },
  );
  return calls;
}
const review = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
  return screen.findByRole('dialog', { name: /couldn’t be saved/ });
};

describe('set-aside edits', () => {
  it('shows the owner’s text as unsaved, never as the page, and markup as plain text', async () => {
    await edits(ME.id, 'd1', '<img src=x onerror=alert(1)> my words', 'read-only');
    shell();
    const panel = await review();
    const item = within(panel).getByRole('listitem', { name: 'Title d1' });
    expect(item).toHaveTextContent('Your access changed to view only');
    expect(item).toHaveTextContent('Not part of the page');
    expect(within(item).getByRole('region', { name: 'Your unsaved text' })).toHaveTextContent(
      '<img src=x onerror=alert(1)> my words',
    );
    expect(item.querySelector('img')).toBeNull();
    expect(
      await within(item).findByRole('link', { name: 'Open the current page' }),
    ).toHaveAttribute('href', `/w/${WS.slug}/d/d1`);
  });

  it('copies the text; when the browser refuses, says so and selects it', async () => {
    await edits(ME.id, 'd1', 'copy me', 'too-large');
    shell();
    const panel = await review();
    const write = vi.fn().mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: write },
      configurable: true,
    });
    await userEvent.click(within(panel).getByRole('button', { name: 'Copy text' }));
    expect(write).toHaveBeenCalledWith('copy me');
    const copied = await within(panel).findByRole('button', { name: 'Copied' });
    write.mockRejectedValueOnce(new Error('denied'));
    await userEvent.click(copied);
    expect(await within(panel).findByRole('alert')).toHaveTextContent('didn’t allow copying');
    expect(String(window.getSelection())).toContain('copy me');
  });

  it('deletes only after confirmation, and only the one chosen', async () => {
    await edits(ME.id, 'd1', 'first', 'too-large');
    await edits(ME.id, 'd2', 'second', 'access-revoked');
    shell();
    const panel = await review();
    const item = within(panel).getByRole('listitem', { name: 'Title d2' });
    expect(within(item).queryByRole('link', { name: 'Open the current page' })).toBeNull();
    await userEvent.click(within(item).getByRole('button', { name: 'Delete these edits' }));
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    await userEvent.click(cancel);
    const s = await store(ME.id);
    expect(await s.listSetAside()).toHaveLength(2);
    await userEvent.click(within(item).getByRole('button', { name: 'Delete these edits' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete edits' }));
    await waitFor(async () =>
      expect((await s.listSetAside()).map((e) => e.pageId)).toEqual(['d1']),
    );
    s.close();
    await waitFor(() =>
      expect(within(panel).queryByRole('listitem', { name: 'Title d2' })).toBeNull(),
    );
  });

  it('another user’s are neither shown nor mentioned nor touched', async () => {
    await edits('someone-else', 'd1', 'private to them', 'read-only');
    await edits(ME.id, 'd2', 'waiting', null);
    shell();
    await screen.findByText('page body');
    await waitFor(() => expect(localData.currentUserId).toBe(ME.id));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(document.body).not.toHaveTextContent('private to them');
    expect(await (await store('someone-else')).listSetAside()).toHaveLength(1);
  });

  it('at start, pages the server says are gone are let go of and their edits offered', async () => {
    await edits(ME.id, 'gone', 'written offline', null);
    await edits(ME.id, 'fine', 'still waiting', null);
    shell((id) => (id === 'gone' ? problem(404, 'DOCUMENT_NOT_FOUND') : json(200, { id })));
    const panel = await review();
    expect(within(panel).getAllByRole('listitem')).toHaveLength(1);
    expect(panel).toHaveTextContent('written offline');
    const s = await store(ME.id);
    expect(await s.loadDoc('gone')).toBeNull();
    expect((await s.loadDoc('fine'))!.record.unsynced).toBe(true);
  });

  it('at start with the server failing, nothing is let go of', async () => {
    await edits(ME.id, 'd1', 'written offline', null);
    const calls = shell(() => problem(503, 'UNAVAILABLE'));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/documents/d1'))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await store(ME.id)).loadDoc('d1'))!.record.unsynced).toBe(true);
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
  });
});
