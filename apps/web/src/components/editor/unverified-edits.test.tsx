/** The page while it can't be checked whether its unsaved edits were refused before. */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DOCUMENT_FRAGMENT } from '@syncspace/shared/editor';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { clearAccessToken } from '@/lib/auth/token-store';
import { LocalStoreError } from '@/lib/local/idb';
import { localData } from '@/lib/local/local-data';
import { LocalUserStore } from '@/lib/local/user-store';
import { nav } from '@/test/render';
import { ME, mockApi, renderApp, workspace, workspaceRoutes } from '@/test/workspace';
import DocumentEditor from './document-editor';

/** A connection that opens and is never answered. */
class OpenSocket extends EventTarget {
  static sent = 0;
  readyState = 0;
  binaryType = 'arraybuffer';
  constructor(readonly url: string) {
    super();
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send() {
    OpenSocket.sent++;
  }
  close() {
    this.readyState = 3;
    queueMicrotask(() => this.dispatchEvent(new Event('close')));
  }
}

const WS = workspace('EDITOR');
let factory: IDBFactory;
beforeEach(() => {
  OpenSocket.sent = 0;
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  clearAccessToken();
  localData.close();
  document.cookie = 'ss_csrf=c; path=/';
  nav.pathname = '/w/acme/d/d1';
  nav.routeParams = { slug: 'acme' };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('says they were not sent, shows them, and lets their owner go on without them', async () => {
  const seed = (await LocalUserStore.open({ factory, userId: ME.id, create: () => true }))!;
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  p.push([new Y.XmlText('My offline words')]);
  doc.getXmlFragment(DOCUMENT_FRAGMENT).push([p]);
  await seed.appendUpdate('d1', WS.id, Y.encodeStateAsUpdate(doc), true, 'Plans');
  seed.close();
  const read = vi
    .spyOn(LocalUserStore.prototype, 'refusedBefore')
    .mockRejectedValue(new LocalStoreError('unknown', 'disk'));
  mockApi(workspaceRoutes(WS));
  renderApp(
    <DocumentEditor
      ws={WS}
      documentId="d1"
      access="EDIT"
      connection={{ url: 'ws://collab.test', WebSocketPolyfill: OpenSocket }}
    />,
  );
  await waitFor(() => expect(screen.getByText(/edits haven’t been sent/)).toBeInTheDocument(), {
    timeout: 5_000,
  });
  expect(screen.getByRole('region', { name: 'Your unsaved text' })).toHaveTextContent(
    'My offline words',
  );
  expect(document.querySelector('[data-status="unverified"]')).toHaveTextContent('Not sent');
  expect(OpenSocket.sent).toBe(0);

  const before = read.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
  expect(screen.getByText(/edits haven’t been sent/)).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Set these edits aside' }));
  expect(await screen.findByText(/couldn’t check whether these edits/)).toBeInTheDocument();
  expect(await screen.findByText(/^Your edits are set aside on this device/)).toBeInTheDocument();
  expect(OpenSocket.sent).toBe(0);
  await userEvent.click(screen.getByRole('button', { name: 'Open the current page' }));
  await waitFor(() => expect(OpenSocket.sent).toBeGreaterThan(0));
  expect(screen.queryByText('My offline words')).not.toBeInTheDocument();
}, 15_000);
