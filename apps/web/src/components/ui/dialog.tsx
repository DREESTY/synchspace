'use client';

import * as D from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

/**
 * Modal dialog (Radix): focus is trapped and restored, Escape and the close button dismiss,
 * and the title/description are wired to aria-labelledby/-describedby.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
  /** Block dismissal (Escape, outside click) while a request is in flight. */
  busy = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  busy?: boolean;
}) {
  return (
    <D.Root open={open} onOpenChange={(o) => (busy && !o ? undefined : onOpenChange(o))}>
      <D.Portal>
        <D.Overlay className="animate-overlay fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" />
        <D.Content
          className={cn(
            'animate-pop shadow-elevated fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-surface p-5 focus:outline-none sm:p-6',
            className,
          )}
          {...(description ? {} : { 'aria-describedby': undefined })}
        >
          <div className="pr-8">
            <D.Title className="text-base font-semibold tracking-tight">{title}</D.Title>
            {description && (
              <D.Description className="mt-1.5 text-sm text-muted-foreground">
                {description}
              </D.Description>
            )}
          </div>
          {children && <div className="mt-4">{children}</div>}
          {footer && (
            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              {footer}
            </div>
          )}
          <D.Close
            disabled={busy}
            className="absolute right-4 top-4 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            <X className="size-4" aria-hidden="true" />
            <span className="sr-only">Close</span>
          </D.Close>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
