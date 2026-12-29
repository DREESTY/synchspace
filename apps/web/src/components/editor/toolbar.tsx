'use client';

import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Code,
  Highlighter,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Minus,
  Quote,
  Redo2,
  SquareCode,
  Strikethrough,
  Type,
  Underline,
  Paperclip,
  Undo2,
} from 'lucide-react';
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { HIGHLIGHT_COLORS, TEXT_COLORS } from '@syncspace/shared/editor';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from '@/components/ui/menu';
import { cn } from '@/lib/cn';
import { useServerReady } from '@/lib/net/connectivity';

const MOD =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
export const shortcut = (keys: string) => keys.replace('Mod', MOD);

/** The block type control's choices. */
const BLOCKS = [
  { value: 'paragraph', label: 'Text' },
  { value: 'h1', label: 'Heading 1' },
  { value: 'h2', label: 'Heading 2' },
  { value: 'h3', label: 'Heading 3' },
] as const;

/**
 * The formatting toolbar (WAI-ARIA toolbar pattern): one tab stop, Left/Right/Home/End move
 * between controls, buttons say whether their format is on (`aria-pressed`) and name their
 * keyboard shortcut. Only shown to people the server lets edit; the server enforces it regardless.
 */
export function EditorToolbar({
  editor,
  onLink,
  onAttach,
}: {
  editor: Editor;
  onLink: () => void;
  /** Opens the file picker (images and PDFs); absent when the page can't take files. */
  onAttach?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const ready = useServerReady();
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      link: e.isActive('link'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      block: e.isActive('heading', { level: 1 })
        ? 'h1'
        : e.isActive('heading', { level: 2 })
          ? 'h2'
          : e.isActive('heading', { level: 3 })
            ? 'h3'
            : 'paragraph',
      align:
        (['center', 'right', 'justify'] as const).find((a) => e.isActive({ textAlign: a })) ??
        'left',
      textColor: (e.getAttributes('textStyle').textColor as string | undefined) ?? null,
      highlight: (e.getAttributes('highlight').color as string | undefined) ?? null,
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const controls = Array.from(
      ref.current?.querySelectorAll<HTMLElement>('[data-toolbar-item]') ?? [],
    ).filter((el) => !el.hasAttribute('disabled'));
    const i = controls.indexOf(document.activeElement as HTMLElement);
    if (i === -1) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? controls.length - 1
          : (i + (event.key === 'ArrowRight' ? 1 : -1) + controls.length) % controls.length;
    for (const c of controls) c.tabIndex = -1;
    controls[next]!.tabIndex = 0;
    controls[next]!.focus();
  };

  const chain = () => editor.chain().focus();
  const AlignIcon =
    { left: AlignLeft, center: AlignCenter, right: AlignRight, justify: AlignJustify }[s.align] ??
    AlignLeft;

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Formatting"
      aria-orientation="horizontal"
      onKeyDown={onKeyDown}
      className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
    >
      <select
        data-toolbar-item
        tabIndex={0}
        aria-label="Text style"
        value={s.block}
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'paragraph') chain().setParagraph().run();
          else
            chain()
              .setHeading({ level: Number(v.slice(1)) as 1 | 2 | 3 })
              .run();
        }}
        className="h-8 shrink-0 rounded-md border-0 bg-transparent px-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {BLOCKS.map((b) => (
          <option key={b.value} value={b.value}>
            {b.label}
          </option>
        ))}
      </select>
      <Sep />
      <Tool
        label="Bold"
        keys="Mod+B"
        pressed={s.bold}
        onClick={() => chain().toggleBold().run()}
        icon={<Bold />}
      />
      <Tool
        label="Italic"
        keys="Mod+I"
        pressed={s.italic}
        onClick={() => chain().toggleItalic().run()}
        icon={<Italic />}
      />
      <Tool
        label="Underline"
        keys="Mod+U"
        pressed={s.underline}
        onClick={() => chain().toggleUnderline().run()}
        icon={<Underline />}
      />
      <Tool
        label="Strikethrough"
        keys="Mod+Shift+S"
        pressed={s.strike}
        onClick={() => chain().toggleStrike().run()}
        icon={<Strikethrough />}
      />
      <Tool
        label="Inline code"
        keys="Mod+E"
        pressed={s.code}
        onClick={() => chain().toggleCode().run()}
        icon={<Code />}
      />
      <ColorMenu
        label="Text color"
        icon={<Type />}
        current={s.textColor}
        colors={TEXT_COLORS}
        swatch={(name) => ({ 'data-text-color': name, children: 'A' })}
        onPick={(name) =>
          name ? chain().setTextColor(name).run() : chain().unsetTextColor().run()
        }
      />
      <ColorMenu
        label="Highlight"
        icon={<Highlighter />}
        current={s.highlight}
        colors={HIGHLIGHT_COLORS}
        swatch={(name) => ({ 'data-highlight': name })}
        onPick={(name) =>
          name ? chain().setHighlight({ color: name }).run() : chain().unsetHighlight().run()
        }
      />
      <Tool label="Link" keys="Mod+K" pressed={s.link} onClick={onLink} icon={<Link2 />} />
      <Sep />
      <Tool
        label="Bulleted list"
        keys="Mod+Shift+8"
        pressed={s.bullet}
        onClick={() => chain().toggleBulletList().run()}
        icon={<List />}
      />
      <Tool
        label="Numbered list"
        keys="Mod+Shift+7"
        pressed={s.ordered}
        onClick={() => chain().toggleOrderedList().run()}
        icon={<ListOrdered />}
      />
      <Tool
        label="Checklist"
        keys="Mod+Shift+9"
        pressed={s.task}
        onClick={() => chain().toggleTaskList().run()}
        icon={<ListChecks />}
      />
      <Tool
        label="Quote"
        keys="Mod+Shift+B"
        pressed={s.quote}
        onClick={() => chain().toggleBlockquote().run()}
        icon={<Quote />}
      />
      <Tool
        label="Code block"
        keys="Mod+Alt+C"
        pressed={s.codeBlock}
        onClick={() => chain().toggleCodeBlock().run()}
        icon={<SquareCode />}
      />
      <Tool label="Divider" onClick={() => chain().setHorizontalRule().run()} icon={<Minus />} />
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            data-toolbar-item
            tabIndex={-1}
            aria-label={`Alignment: ${s.align}`}
            className={toolClass(false)}
          >
            <AlignIcon aria-hidden="true" />
          </button>
        </MenuTrigger>
        <MenuContent align="start" className="min-w-40">
          {(
            [
              ['left', 'Align left', AlignLeft, 'Mod+Shift+L'],
              ['center', 'Center', AlignCenter, 'Mod+Shift+E'],
              ['right', 'Align right', AlignRight, 'Mod+Shift+R'],
              ['justify', 'Justify', AlignJustify, 'Mod+Shift+J'],
            ] as const
          ).map(([value, label, Icon, keys]) => (
            <MenuItem
              key={value}
              icon={<Icon />}
              onSelect={() => chain().setTextAlign(value).run()}
            >
              <span className="flex-1">{label}</span>
              <kbd className="text-xs text-muted-foreground">{shortcut(keys)}</kbd>
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      {onAttach && (
        <>
          <Sep />
          <Tool
            label={ready ? 'Insert image or PDF' : 'Insert image or PDF (not available offline)'}
            disabled={!ready}
            onClick={onAttach}
            icon={<Paperclip />}
          />
        </>
      )}
      <Sep />
      <Tool
        label="Undo"
        keys="Mod+Z"
        disabled={!s.canUndo}
        onClick={() => chain().undo().run()}
        icon={<Undo2 />}
      />
      <Tool
        label="Redo"
        keys="Mod+Shift+Z"
        disabled={!s.canRedo}
        onClick={() => chain().redo().run()}
        icon={<Redo2 />}
      />
    </div>
  );
}

function toolClass(pressed: boolean) {
  return cn(
    'flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4',
    pressed && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary',
  );
}

function Tool({
  label,
  keys,
  pressed,
  disabled,
  onClick,
  icon,
}: {
  label: string;
  keys?: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <button
      type="button"
      data-toolbar-item
      tabIndex={-1}
      aria-label={label}
      aria-pressed={pressed}
      aria-keyshortcuts={keys?.replace('Mod', 'Control')}
      title={keys ? `${label} (${shortcut(keys)})` : label}
      disabled={disabled}
      // Keep the editor's selection: the click must not move focus away first.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={toolClass(!!pressed)}
    >
      {icon}
    </button>
  );
}

function Sep() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-border" />;
}

function ColorMenu({
  label,
  icon,
  current,
  colors,
  swatch,
  onPick,
}: {
  label: string;
  icon: ReactNode;
  current: string | null;
  colors: readonly { name: string; label: string }[];
  swatch: (name: string) => Record<string, unknown>;
  onPick: (name: string | null) => void;
}) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          data-toolbar-item
          tabIndex={-1}
          aria-label={current ? `${label}: ${current}` : label}
          title={label}
          className={toolClass(!!current)}
        >
          {icon}
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="min-w-44">
        <MenuLabel>{label}</MenuLabel>
        <MenuItem onSelect={() => onPick(null)}>
          <span className="size-5 rounded border border-border" aria-hidden="true" />
          Default
        </MenuItem>
        {colors.map((c) => (
          <MenuItem key={c.name} onSelect={() => onPick(c.name)} aria-checked={current === c.name}>
            <span
              aria-hidden="true"
              className="ss-swatch flex size-5 items-center justify-center rounded border border-border text-xs font-semibold"
              {...swatch(c.name)}
            />
            {c.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
