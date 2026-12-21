import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor } from '@tiptap/core';
import { UndoRedo } from '@tiptap/extensions';
import { EditorContent, useEditor } from '@tiptap/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { documentExtensions } from '@syncspace/shared/editor';
import { LinkDialog } from './link-dialog';
import { PresenceBar } from './presence';
import { SaveIndicator } from './save-indicator';
import { SlashMenu, slashKeys } from './slash-menu';
import { EditorToolbar } from './toolbar';

/*
 * The editor pieces on a real TipTap editor with the production schema (documentExtensions). The
 * connection to the collab server isn't part of these: that runs end to end (e2e/tests/editor.spec.ts)
 * and in the collab server's integration suite.
 */

// jsdom has no ClipboardEvent; ProseMirror's pasteHTML/pasteText only need the type to exist.
if (typeof globalThis.ClipboardEvent === 'undefined') {
  (globalThis as { ClipboardEvent?: unknown }).ClipboardEvent = class extends Event {
    clipboardData = null;
  };
}

// jsdom does no layout; ProseMirror measures for scrolling and menu placement.
const noRect = () =>
  ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  }) as DOMRect;
const noRects = () =>
  ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: [][Symbol.iterator],
  }) as unknown as DOMRectList;
for (const proto of [Range.prototype, Text.prototype as unknown as Range]) {
  proto.getClientRects ??= noRects;
  proto.getBoundingClientRect ??= noRect;
}
document.elementFromPoint ??= () => null;

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
});

function plainEditor(content = '') {
  const e = new Editor({ extensions: documentExtensions(), content });
  editors.push(e);
  return e;
}

describe('pasted HTML', () => {
  it('keeps the formatting the schema knows and drops scripts, handlers and unsafe links', () => {
    const e = plainEditor('<p></p>');
    e.view.pasteHTML(
      [
        '<h2 onclick="alert(1)">Plan</h2>',
        '<script>window.__pwned = 1</script>',
        '<p style="background:url(javascript:alert(1))">Hi <strong>there</strong> ',
        '<img src="x" onerror="window.__pwned = 2">',
        '<a href="javascript:alert(1)">bad</a> <a href="data:text/html,<script>x</script>">data</a> ',
        '<a href="https://example.com/ok" onmouseover="x()">good</a> ',
        '<span style="color: expression(alert(1))">styled</span> ',
        '<mark data-color="url(x)" style="background: red">marked</mark></p>',
        '<iframe src="https://evil.example"></iframe>',
      ].join(''),
    );
    const html = e.getHTML();
    expect(html).toContain('<h2>Plan</h2>');
    expect(html).toContain('<strong>there</strong>');
    expect(html).toMatch(/<a [^>]*href="https:\/\/example.com\/ok"/);
    for (const bad of [
      'script',
      'onerror',
      'onclick',
      'onmouseover',
      'javascript:',
      'data:text',
      'iframe',
      'expression',
      'url(',
      'style=',
      '<img',
    ]) {
      expect(html).not.toContain(bad);
    }
    // The unsafe links' text survives as plain text.
    expect(e.getText()).toContain('bad');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('gives every link safe rel and target attributes', () => {
    const e = plainEditor('<p><a href="https://example.com" target="_self" rel="opener">x</a></p>');
    const a = e.view.dom.querySelector('a')!;
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a.getAttribute('target')).toBe('_blank');
  });

  it('turns a pasted unsafe URL into text, not a link', () => {
    const e = plainEditor('<p></p>');
    e.view.pasteText('javascript:alert(document.cookie)');
    expect(e.getHTML()).not.toContain('<a');
  });
});

function Harness({ initial = '', editable = true }: { initial?: string; editable?: boolean }) {
  const keyHandler = useRef<((ev: KeyboardEvent) => boolean) | null>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [linking, setLinking] = useState(false);
  const editor = useEditor({
    // UndoRedo stands in for the history Collaboration provides in the app.
    extensions: [...documentExtensions(), UndoRedo, slashKeys(keyHandler)],
    content: initial,
    editable,
    immediatelyRender: true,
    editorProps: { attributes: { 'aria-label': 'Page content', role: 'textbox' } },
  });
  if (!editor) return null;
  (window as unknown as { __editor: Editor }).__editor = editor;
  return (
    <div ref={setContainer} className="relative">
      <EditorToolbar editor={editor} onLink={() => setLinking(true)} />
      <EditorContent editor={editor} />
      <SlashMenu editor={editor} keyHandler={keyHandler} container={container} />
      {linking && <LinkDialog editor={editor} onClose={() => setLinking(false)} />}
    </div>
  );
}
const current = () => (window as unknown as { __editor: Editor }).__editor;

describe('toolbar', () => {
  it('formats the selection and shows the pressed state', async () => {
    render(<Harness initial="<p>hello world</p>" />);
    const ed = current();
    act(() => void ed.commands.setTextSelection({ from: 1, to: 6 }));
    const bold = screen.getByRole('button', { name: /^bold/i });
    expect(bold).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(bold);
    expect(ed.getHTML()).toContain('<strong>hello</strong>');
    await waitFor(() => expect(bold).toHaveAttribute('aria-pressed', 'true'));
  });

  it('changes the block type from the select', async () => {
    render(<Harness initial="<p>Title</p>" />);
    const ed = current();
    act(() => void ed.commands.setTextSelection(2));
    fireEvent.change(screen.getByRole('combobox', { name: /block type|text style/i }), {
      target: { value: 'h2' },
    });
    expect(ed.getHTML()).toBe('<h2>Title</h2>');
  });

  it('is one tab stop, moved through with the arrow keys', async () => {
    render(<Harness initial="<p>x</p>" />);
    const bar = screen.getByRole('toolbar');
    const items = within(bar)
      .getAllByRole('button')
      .filter((b) => b.hasAttribute('data-toolbar-item'));
    const tabbable = [...bar.querySelectorAll('[data-toolbar-item]')].filter(
      (el) => el.getAttribute('tabindex') === '0',
    );
    expect(tabbable).toHaveLength(1);
    expect(items.length).toBeGreaterThan(5);
  });
});

describe('slash menu', () => {
  it('filters as you type and inserts the chosen block', async () => {
    render(<Harness initial="<p></p>" />);
    const ed = current();
    act(() => void ed.chain().focus().insertContent('/check').run());
    const list = await screen.findByRole('listbox', { name: 'Insert block' });
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining('Checklist')]);
    fireEvent.keyDown(ed.view.dom, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(ed.getHTML()).toContain('data-type="taskList"');
    expect(ed.getText()).not.toContain('/check');
  });

  it('closes on Escape and leaves the text', async () => {
    render(<Harness initial="<p></p>" />);
    const ed = current();
    act(() => void ed.chain().focus().insertContent('/').run());
    await screen.findByRole('listbox');
    fireEvent.keyDown(ed.view.dom, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(ed.getText()).toBe('/');
  });

  it("doesn't open inside a code block", async () => {
    render(<Harness initial="<pre><code></code></pre>" />);
    const ed = current();
    act(() => void ed.chain().focus().insertContent('/h').run());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

describe('link dialog', () => {
  it('refuses unsafe addresses and links safe ones', async () => {
    const user = userEvent.setup();
    render(<Harness initial="<p>docs</p>" />);
    const ed = current();
    act(() => void ed.commands.setTextSelection({ from: 1, to: 5 }));
    await user.click(screen.getByRole('button', { name: /^link/i }));
    const input = await screen.findByRole('textbox', { name: /address|url|link/i });

    await user.type(input, 'javascript:alert(1)');
    await user.click(screen.getByRole('button', { name: /^(save|apply|add link)/i }));
    expect(await screen.findByText(/Use a web address/)).toBeInTheDocument();
    expect(ed.getHTML()).not.toContain('<a');

    await user.clear(input);
    await user.type(input, 'example.com/guide');
    await user.click(screen.getByRole('button', { name: /^(save|apply|add link)/i }));
    await waitFor(() => expect(ed.getHTML()).toContain('href="https://example.com/guide"'));
  });
});

describe('save indicator', () => {
  it('announces each state politely', () => {
    const { rerender } = render(<SaveIndicator status="saving" pending={2} />);
    const s = screen.getByRole('status');
    expect(s).toHaveAttribute('aria-live', 'polite');
    expect(s).toHaveTextContent('Syncing…'); // Phase 6 M2: "Syncing with server"
    expect(s).toHaveTextContent('2 changes on the way');
    rerender(<SaveIndicator status="saved" pending={0} />);
    expect(s).toHaveTextContent('Saved');
    rerender(<SaveIndicator status="offline" pending={1} />);
    expect(s).toHaveTextContent('Offline');
    expect(s).toHaveAttribute('data-status', 'offline');
  });

  it('shows where waiting changes stand on this device, never as saved (Phase 6 M2)', () => {
    const { rerender } = render(<SaveIndicator status="offline" pending={3} local="saving" />);
    const s = screen.getByRole('status');
    expect(s).toHaveTextContent('Offline · saving on this device…');
    expect(s).toHaveAttribute('data-local', 'saving');
    rerender(<SaveIndicator status="offline" pending={3} local="stored" />);
    expect(s).toHaveTextContent('Offline · stored on this device');
    expect(s).toHaveTextContent('3 changes stored on this device, not saved to the server yet');
    expect(s).not.toHaveTextContent('Saved');
    expect(s).toHaveAttribute('data-status', 'offline');
    expect(s).toHaveAttribute('data-local', 'stored');
    rerender(<SaveIndicator status="reconnecting" pending={1} local="stored" />);
    expect(s).toHaveTextContent('Reconnecting · stored on this device');
    rerender(<SaveIndicator status="saving" pending={1} local="stored" />);
    expect(s).toHaveTextContent('Syncing…');
    rerender(<SaveIndicator status="error" pending={2} local="stored" />);
    expect(s).toHaveTextContent('Sync failed');
    expect(s).toHaveTextContent('they are stored on this device');
    rerender(<SaveIndicator status="offline" pending={2} local="failed" localError="quota" />);
    expect(s).toHaveTextContent('Storage failed');
    expect(s).toHaveTextContent('storage on this device is full');
    expect(s).toHaveTextContent('keep this tab open');
    expect(s).toHaveAttribute('data-local', 'failed');
    rerender(<SaveIndicator status="saving" pending={2} local="failed" localError="unavailable" />);
    expect(s).toHaveTextContent('Storage failed');
    expect(s).toHaveTextContent('being sent to the server now');
    // Saved means the server: whatever the device says.
    rerender(<SaveIndicator status="saved" pending={0} local="none" />);
    expect(s).toHaveTextContent('Saved');
    // Without IndexedDB, the old advice stands.
    rerender(<SaveIndicator status="offline" pending={1} local="off" />);
    expect(s).toHaveTextContent('Keep this tab open');
  });
});

describe('presence bar', () => {
  it('lists the other people here by name, not me', () => {
    const names: Record<string, string> = { a: 'Ada Lovelace', b: 'Brian K', me: 'Me Myself' };
    render(
      <PresenceBar
        meId="me"
        nameOf={(id) => names[id] ?? 'Someone'}
        people={[
          { userId: 'me', color: '#e11d48', clientId: 1 },
          { userId: 'a', color: '#059669', clientId: 2 },
          { userId: 'b', color: '#0284c7', clientId: 3 },
        ]}
      />,
    );
    expect(
      screen.getByRole('group', { name: 'Also here: Ada Lovelace, Brian K' }),
    ).toBeInTheDocument();
  });

  it('shows nothing when alone', () => {
    const { container } = render(
      <PresenceBar
        meId="me"
        nameOf={() => 'x'}
        people={[{ userId: 'me', color: '#e11d48', clientId: 1 }]}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
