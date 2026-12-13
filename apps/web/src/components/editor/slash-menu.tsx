'use client';

import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import {
  Heading1,
  Heading2,
  Heading3,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Pilcrow,
  Quote,
  SquareCode,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type MutableRefObject } from 'react';
import { cn } from '@/lib/cn';

interface SlashCommand {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  icon: LucideIcon;
  run: (editor: Editor) => void;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    id: 'text',
    label: 'Text',
    hint: 'Plain paragraph',
    keywords: 'paragraph p',
    icon: Pilcrow,
    run: (e) => e.chain().focus().setParagraph().run(),
  },
  {
    id: 'h1',
    label: 'Heading 1',
    hint: 'Large section heading',
    keywords: 'title h1',
    icon: Heading1,
    run: (e) => e.chain().focus().setHeading({ level: 1 }).run(),
  },
  {
    id: 'h2',
    label: 'Heading 2',
    hint: 'Medium section heading',
    keywords: 'subtitle h2',
    icon: Heading2,
    run: (e) => e.chain().focus().setHeading({ level: 2 }).run(),
  },
  {
    id: 'h3',
    label: 'Heading 3',
    hint: 'Small section heading',
    keywords: 'h3',
    icon: Heading3,
    run: (e) => e.chain().focus().setHeading({ level: 3 }).run(),
  },
  {
    id: 'bullet',
    label: 'Bulleted list',
    hint: 'A simple list',
    keywords: 'ul unordered bullets',
    icon: List,
    run: (e) => e.chain().focus().toggleBulletList().run(),
  },
  {
    id: 'ordered',
    label: 'Numbered list',
    hint: 'A list with numbers',
    keywords: 'ol ordered numbers',
    icon: ListOrdered,
    run: (e) => e.chain().focus().toggleOrderedList().run(),
  },
  {
    id: 'task',
    label: 'Checklist',
    hint: 'Track tasks with checkboxes',
    keywords: 'todo task checkbox',
    icon: ListChecks,
    run: (e) => e.chain().focus().toggleTaskList().run(),
  },
  {
    id: 'quote',
    label: 'Quote',
    hint: 'Set text apart',
    keywords: 'blockquote citation',
    icon: Quote,
    run: (e) => e.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'code',
    label: 'Code block',
    hint: 'Monospaced code',
    keywords: 'pre snippet',
    icon: SquareCode,
    run: (e) => e.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: 'divider',
    label: 'Divider',
    hint: 'A horizontal line',
    keywords: 'hr rule separator',
    icon: Minus,
    run: (e) => e.chain().focus().setHorizontalRule().run(),
  },
];

type KeyHandler = (event: KeyboardEvent) => boolean;

/**
 * Hands editor key presses to the open slash menu first (Up, Down, Enter, Tab, Escape). The menu
 * registers its handler in the ref; without an open menu the editor handles keys as usual.
 */
export function slashKeys(handler: MutableRefObject<KeyHandler | null>) {
  return Extension.create({
    name: 'slashKeys',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: new PluginKey('slashKeys'),
          props: { handleKeyDown: (_view, event) => handler.current?.(event) ?? false },
        }),
      ];
    },
  });
}

interface Trigger {
  from: number;
  to: number;
  query: string;
  top: number;
  left: number;
}

function findTrigger(editor: Editor, container: HTMLElement | null): Trigger | null {
  const { selection } = editor.state;
  if (!selection.empty || !editor.isEditable) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parent.type.name === 'codeBlock') return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '￼');
  const m = /(?:^|\s)\/([\w-]{0,24})$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? '';
  let top = 0;
  let left = 0;
  try {
    const at = editor.view.coordsAtPos($from.pos);
    const box = container?.getBoundingClientRect();
    top = at.bottom - (box?.top ?? 0) + 6;
    left = at.left - (box?.left ?? 0);
  } catch {
    // No layout (tests): the menu still works by keyboard.
  }
  return { from: $from.pos - query.length - 1, to: $from.pos, query, top, left };
}

/**
 * Type "/" at the start of a line (or after a space) to insert a block. Arrow keys choose, Enter or
 * Tab inserts, Escape closes. The editor keeps focus; the list is announced through
 * `aria-activedescendant` on the editor.
 */
export function SlashMenu({
  editor,
  keyHandler,
  container,
}: {
  editor: Editor;
  keyHandler: MutableRefObject<KeyHandler | null>;
  container: HTMLElement | null;
}) {
  const id = useId();
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [active, setActive] = useState(0);
  const dismissedAt = useRef<number | null>(null);

  useEffect(() => {
    const update = () => {
      const t = findTrigger(editor, container);
      // Escape keeps it closed until the trigger changes position.
      if (t && dismissedAt.current === t.from) return setTrigger(null);
      if (!t) dismissedAt.current = null;
      setTrigger((prev) => {
        if (!t || prev?.query !== t.query) setActive(0);
        return t;
      });
    };
    const close = () => setTrigger(null);
    editor.on('transaction', update);
    editor.on('blur', close);
    return () => {
      editor.off('transaction', update);
      editor.off('blur', close);
    };
  }, [editor, container]);

  const q = trigger?.query.toLowerCase() ?? '';
  const items = SLASH_COMMANDS.filter(
    (c) => !q || c.label.toLowerCase().includes(q) || c.keywords.includes(q),
  );

  const choose = (c: SlashCommand) => {
    if (!trigger) return;
    editor.chain().focus().deleteRange({ from: trigger.from, to: trigger.to }).run();
    c.run(editor);
    setTrigger(null);
  };

  useEffect(() => {
    const dom = editor.view.dom;
    if (trigger && items.length) {
      dom.setAttribute('aria-controls', `${id}-list`);
      dom.setAttribute('aria-activedescendant', `${id}-${items[active]?.id ?? ''}`);
      dom.setAttribute('aria-expanded', 'true');
    } else {
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
      dom.removeAttribute('aria-expanded');
    }
    keyHandler.current =
      trigger && items.length
        ? (event) => {
            if (event.key === 'ArrowDown') setActive((a) => (a + 1) % items.length);
            else if (event.key === 'ArrowUp')
              setActive((a) => (a - 1 + items.length) % items.length);
            else if (event.key === 'Enter' || event.key === 'Tab')
              choose(items[active] ?? items[0]!);
            else if (event.key === 'Escape') {
              dismissedAt.current = trigger.from;
              setTrigger(null);
            } else return false;
            return true;
          }
        : null;
  });

  if (!trigger || items.length === 0) return null;
  return (
    <ul
      id={`${id}-list`}
      role="listbox"
      aria-label="Insert block"
      className="shadow-elevated absolute z-30 max-h-80 w-64 overflow-y-auto rounded-lg border border-border bg-surface p-1 text-sm"
      style={{ top: trigger.top, left: Math.max(0, trigger.left) }}
    >
      {items.map((c, i) => (
        <li
          key={c.id}
          id={`${id}-${c.id}`}
          role="option"
          aria-selected={i === active}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => setActive(i)}
          onClick={() => choose(c)}
          className={cn(
            'flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5',
            i === active && 'bg-muted',
          )}
        >
          <span className="flex size-8 items-center justify-center rounded-md border border-border bg-background">
            <c.icon className="size-4 text-muted-foreground" aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <span className="block font-medium">{c.label}</span>
            <span className="block truncate text-xs text-muted-foreground">{c.hint}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
