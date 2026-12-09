'use client';

import { AlertCircle } from 'lucide-react';
import { useId, type ReactElement, type ReactNode, cloneElement, isValidElement } from 'react';
import { cn } from '@/lib/cn';

interface FieldProps {
  label: ReactNode;
  error?: string | undefined;
  hint?: ReactNode;
  /** Extra content on the label row (e.g. "Forgot password?" link). */
  aside?: ReactNode;
  className?: string;
  children: ReactElement<Record<string, unknown>>;
}

/**
 * Label + control + hint/error, wired for assistive tech: the control gets `id`,
 * `aria-invalid` and `aria-describedby` pointing at the hint and error text.
 */
export function Field({ label, error, hint, aside, className, children }: FieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  const control = isValidElement(children)
    ? cloneElement(children, {
        id,
        'aria-invalid': error ? true : undefined,
        'aria-describedby': describedBy,
      })
    : children;
  return (
    <div className={cn('space-y-1.5', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        {aside}
      </div>
      {control}
      {hint && !error && (
        <div id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </div>
      )}
      {error && (
        <p id={errorId} className="flex items-center gap-1.5 text-xs font-medium text-danger">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
}
