'use client';

import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import { Bold, Highlighter, Italic, Link2, Strikethrough, Underline } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { shortcut } from './toolbar';

/**
 * A small formatting bar above selected text (pointer convenience). Everything in it is also in the
 * main toolbar and on the keyboard, so it stays out of the tab order and away from focus.
 */
export function SelectionToolbar({
  editor,
  container,
  onLink,
}: {
  editor: Editor;
  container: HTMLElement | null;
  onLink: () => void;
}) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      link: e.isActive('link'),
      highlight: e.isActive('highlight'),
    }),
  });

  useEffect(() => {
    const update = () => {
      const { selection } = editor.state;
      if (
        selection.empty ||
        // An image or file card is selected as a whole: it has its own options, not text styles.
        selection instanceof NodeSelection ||
        !editor.isFocused ||
        !editor.isEditable ||
        editor.isActive('codeBlock')
      ) {
        setPos(null);
        return;
      }
      try {
        const start = editor.view.coordsAtPos(selection.from);
        const end = editor.view.coordsAtPos(selection.to);
        const box = container?.getBoundingClientRect();
        if (!box) return setPos(null);
        setPos({
          top: Math.min(start.top, end.top) - box.top - 44,
          left: Math.max(0, (start.left + end.left) / 2 - box.left - 110),
        });
      } catch {
        setPos(null); // no layout
      }
    };
    editor.on('selectionUpdate', update);
    editor.on('blur', update);
    editor.on('focus', update);
    return () => {
      editor.off('selectionUpdate', update);
      editor.off('blur', update);
      editor.off('focus', update);
    };
  }, [editor, container]);

  if (!pos) return null;
  const chain = () => editor.chain().focus();
  return (
    <div
      role="toolbar"
      aria-label="Selection formatting"
      className="shadow-elevated absolute z-30 flex items-center gap-0.5 rounded-lg border border-border bg-surface p-1"
      style={{ top: Math.max(0, pos.top), left: pos.left }}
    >
      <Btn
        label="Bold"
        keys="Mod+B"
        on={s.bold}
        onClick={() => chain().toggleBold().run()}
        icon={<Bold />}
      />
      <Btn
        label="Italic"
        keys="Mod+I"
        on={s.italic}
        onClick={() => chain().toggleItalic().run()}
        icon={<Italic />}
      />
      <Btn
        label="Underline"
        keys="Mod+U"
        on={s.underline}
        onClick={() => chain().toggleUnderline().run()}
        icon={<Underline />}
      />
      <Btn
        label="Strikethrough"
        keys="Mod+Shift+S"
        on={s.strike}
        onClick={() => chain().toggleStrike().run()}
        icon={<Strikethrough />}
      />
      <Btn
        label="Highlight"
        keys="Mod+Shift+H"
        on={s.highlight}
        onClick={() =>
          s.highlight
            ? chain().unsetHighlight().run()
            : chain().setHighlight({ color: 'yellow' }).run()
        }
        icon={<Highlighter />}
      />
      <Btn label="Link" keys="Mod+K" on={s.link} onClick={onLink} icon={<Link2 />} />
    </div>
  );
}

function Btn({
  label,
  keys,
  on,
  onClick,
  icon,
}: {
  label: string;
  keys: string;
  on: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      aria-pressed={on}
      title={`${label} (${shortcut(keys)})`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        'flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground [&_svg]:size-4',
        on && 'bg-primary/10 text-primary',
      )}
    >
      {icon}
    </button>
  );
}
