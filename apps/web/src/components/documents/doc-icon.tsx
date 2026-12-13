import { FileText, Lock } from 'lucide-react';
import { cn } from '@/lib/cn';

/** A page's icon: its emoji if it has one, otherwise a page glyph. Titles and emoji render as text. */
export function DocIcon({ emoji, className }: { emoji?: string | undefined; className?: string }) {
  if (emoji)
    return (
      <span
        className={cn('inline-flex w-4 shrink-0 justify-center text-sm', className)}
        aria-hidden="true"
      >
        {emoji}
      </span>
    );
  return (
    <FileText
      className={cn('size-4 shrink-0 text-muted-foreground', className)}
      aria-hidden="true"
    />
  );
}

export function PrivateMark({ className }: { className?: string }) {
  return (
    <Lock
      className={cn('size-3 shrink-0 text-muted-foreground', className)}
      aria-label="Private"
      role="img"
    />
  );
}

export const untitled = (title: string | undefined) => (title?.trim() ? title : 'Untitled');
