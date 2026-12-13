import { screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { EditorContent } from '@tiptap/react';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { AttachmentsProvider } from '@/components/attachments/attachments-context';
import type { AttachmentView } from '@/lib/api/types';
import { json, problem } from '@/test/fetch-mock';
import { mockApi, renderApp } from '@/test/workspace';
import { editorDocumentExtensions, insertUploaded, rememberPosition } from './attachment-nodes';

/*
 * The attachment nodes in the editor: how they are inserted (only once uploaded, in order, where
 * they were put even while others edit) and how they show (signed links fetched by id, a card for a
 * PDF, an "unavailable" state). Uploading in real browsers runs end to end (e2e/tests/attachments).
 */

if (typeof globalThis.ClipboardEvent === 'undefined') {
  (globalThis as { ClipboardEvent?: unknown }).ClipboardEvent = class extends Event {
    clipboardData = null;
  };
}

const IMG = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const PDF = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const view = (id: string, kind: 'IMAGE' | 'PDF', extra: Partial<AttachmentView> = {}) =>
  ({
    id,
    documentId: 'd-1',
    filename: kind === 'IMAGE' ? 'cat.png' : 'Q3 report.pdf',
    mimeType: kind === 'IMAGE' ? 'image/png' : 'application/pdf',
    kind,
    sizeBytes: 2048,
    createdAt: '2026-01-01T00:00:00Z',
    ...extra,
  }) as AttachmentView;

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
});

function collabEditor(doc = new Y.Doc()) {
  const e = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [
      ...editorDocumentExtensions(),
      Collaboration.configure({ document: doc, field: 'default' }),
    ],
  });
  editors.push(e);
  return e;
}

describe('inserting uploads', () => {
  it('inserts an image or a PDF card, one after the other, where they were put', () => {
    const e = collabEditor();
    e.commands.insertContent('Architecture');
    let at = rememberPosition(e, e.state.selection.to);
    for (const a of [view(IMG, 'IMAGE'), view(PDF, 'PDF')]) {
      expect(insertUploaded(e, a, at)).toBe(true);
      at = rememberPosition(e, e.state.selection.to);
    }
    expect(e.getJSON().content!.map((n) => n.type)).toEqual([
      'paragraph',
      'image',
      'fileAttachment',
    ]);
    expect(e.getJSON().content![1]!.attrs).toEqual({
      attachmentId: IMG,
      alt: '',
      width: 100,
      align: 'center',
    });
  });

  it('keeps its place while a collaborator types above it', () => {
    const shared = new Y.Doc();
    const mine = collabEditor(shared);
    mine.commands.setContent('<p>one</p><p>two</p>');
    const endOfTwo = mine.state.doc.content.size - 1;
    const at = rememberPosition(mine, endOfTwo);
    // Someone else adds a paragraph at the top while the file uploads.
    const theirs = collabEditor(shared);
    theirs.commands.insertContentAt(0, '<p>zero, added meanwhile</p>');
    expect(mine.getText()).toContain('zero');
    insertUploaded(mine, view(IMG, 'IMAGE'), at);
    const types: string[] = [];
    mine.state.doc.forEach((n) =>
      types.push(n.type.name + (n.textContent ? `:${n.textContent}` : '')),
    );
    expect(types).toEqual([
      'paragraph:zero, added meanwhile',
      'paragraph:one',
      'paragraph:two',
      'image',
    ]);
  });

  it('writes nothing when the editor became read-only or closed meanwhile', () => {
    const e = collabEditor();
    e.commands.insertContent('Text');
    const before = JSON.stringify(e.getJSON());
    const at = rememberPosition(e, e.state.selection.to);
    e.setEditable(false);
    expect(insertUploaded(e, view(IMG, 'IMAGE'), at)).toBe(false);
    expect(JSON.stringify(e.getJSON())).toBe(before);
    e.destroy();
    expect(insertUploaded(e, view(IMG, 'IMAGE'), at)).toBe(false);
  });
});

describe('pasted content', () => {
  it("doesn't turn an external <img> into an image: only uploads add images", () => {
    const e = collabEditor();
    e.view.pasteHTML(
      '<p>a</p><img src="https://evil.example/track.png"><figure data-type="image" src="https://x"></figure>' +
        `<figure data-type="image" data-attachment-id="${IMG}" style="x" onerror="y"></figure>`,
    );
    const html = e.getHTML();
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('style=');
    // A copied attachment (from SyncSpace itself) keeps its id only.
    expect(e.getJSON().content!.filter((n) => n.type === 'image')).toHaveLength(1);
  });
});

describe('node views', () => {
  const BASE = '/api/v1/workspaces/ws-1/documents/d-1/attachments';

  function show(content: string, route: Parameters<typeof mockApi>[0], canEdit = true) {
    const calls = mockApi(route);
    const e = new Editor({ extensions: editorDocumentExtensions(), content, editable: canEdit });
    editors.push(e);
    renderApp(
      <AttachmentsProvider workspaceId="ws-1" documentId="d-1" canEdit={canEdit}>
        <EditorContent editor={e} />
      </AttachmentsProvider>,
      { requireAuth: false },
    );
    return calls;
  }

  it('shows an image from a short-lived link fetched by id, with its alt text', async () => {
    const calls = show(
      `<figure data-type="image" data-attachment-id="${IMG}" data-alt="A cat"></figure>`,
      (url) =>
        url.pathname === `${BASE}/${IMG}/url`
          ? json(200, {
              url: 'http://storage.test/k?X-Amz-Signature=s',
              expiresAt: '2026-01-01T00:01:00Z',
            })
          : undefined,
    );
    const img = await screen.findByRole('img', { name: 'A cat' });
    expect(img).toHaveAttribute('src', 'http://storage.test/k?X-Amz-Signature=s');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(calls.some((c) => c.url.includes(`${BASE}/${IMG}/url`))).toBe(true);
  });

  it('shows an image it may not load as unavailable', async () => {
    show(`<figure data-type="image" data-attachment-id="${IMG}"></figure>`, (url) =>
      url.pathname.endsWith('/url') ? problem(404, 'ATTACHMENT_NOT_FOUND') : undefined,
    );
    expect(await screen.findByRole('img', { name: 'Image unavailable' })).toBeInTheDocument();
  });

  it('shows a PDF as a card with name, size, open and download, never embedded', async () => {
    const { container } = { container: document.body };
    show(`<div data-type="file-attachment" data-attachment-id="${PDF}"></div>`, (url) =>
      url.pathname === `${BASE}/${PDF}` ? json(200, view(PDF, 'PDF')) : undefined,
    );
    expect(await screen.findByText('Q3 report.pdf')).toBeInTheDocument();
    expect(screen.getByText('PDF · 2 KB')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Open Q3 report.pdf in a new tab' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download Q3 report.pdf' })).toBeInTheDocument();
    expect(container.querySelector('iframe, embed, object')).toBeNull();
  });

  it('shows a deleted PDF as unavailable', async () => {
    show(`<div data-type="file-attachment" data-attachment-id="${PDF}"></div>`, (url) =>
      url.pathname === `${BASE}/${PDF}` ? problem(404, 'ATTACHMENT_NOT_FOUND') : undefined,
    );
    await waitFor(() => expect(screen.getByText('File unavailable')).toBeInTheDocument());
  });
});
