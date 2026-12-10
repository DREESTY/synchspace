'use client';

import { Check } from 'lucide-react';
import type { IconColor } from '@/lib/api/types';
import { cn } from '@/lib/cn';
import { ICON_COLORS } from '@/lib/workspaces/model';

/** Radio group of the backend's icon colors. */
export function ColorPicker({
  value,
  onChange,
  disabled,
}: {
  value: IconColor | undefined;
  onChange: (c: IconColor) => void;
  disabled?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label="Icon color" className="flex flex-wrap gap-2">
      {(Object.keys(ICON_COLORS) as IconColor[]).map((c) => {
        const selected = (value ?? 'INDIGO') === c;
        return (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={c.charAt(0) + c.slice(1).toLowerCase()}
            disabled={disabled}
            onClick={() => onChange(c)}
            className={cn(
              'flex size-7 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50',
              selected && 'ring-2 ring-foreground/70 ring-offset-2 ring-offset-background',
            )}
            style={{ backgroundColor: ICON_COLORS[c] }}
          >
            {selected && <Check className="size-3.5 text-white" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}
