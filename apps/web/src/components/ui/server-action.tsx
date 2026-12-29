'use client';

import type { ComponentProps } from 'react';
import { cn } from '@/lib/cn';
import { NEEDS_SERVER, useServerReady } from '@/lib/net/connectivity';
import { Button, type ButtonProps } from './button';
import { MenuItem } from './menu';

/** The banner that explains why actions are unavailable (see ConnectionBanner). */
export const CONNECTION_NOTICE_ID = 'connection-notice';

/** Attributes for a control that needs the server and can't be used now; focusable, explained. */
export const blockedProps = {
  'aria-disabled': true,
  'aria-describedby': CONNECTION_NOTICE_ID,
  title: NEEDS_SERVER,
} as const;

/**
 * A button for something only the server can do (Phase 6 M3): while the app is offline or not
 * verified it stays focusable but does nothing (a submit button doesn't submit, Enter included)
 * and says why. The API client refuses such calls anyway.
 */
export function ServerButton({ className, onClick, ...props }: ButtonProps) {
  const ready = useServerReady();
  if (ready) return <Button className={className} onClick={onClick} {...props} />;
  return (
    <Button
      {...props}
      {...blockedProps}
      className={cn(className, 'cursor-not-allowed opacity-60')}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

/** A menu entry for something only the server can do: shown, unavailable and labelled offline. */
export function ServerMenuItem({ children, disabled, ...props }: ComponentProps<typeof MenuItem>) {
  const ready = useServerReady();
  return (
    <MenuItem {...props} disabled={disabled || !ready} title={ready ? undefined : NEEDS_SERVER}>
      {ready ? (
        children
      ) : (
        <>
          <span className="flex-1">{children}</span>
          <span className="text-xs">Needs connection</span>
        </>
      )}
    </MenuItem>
  );
}
