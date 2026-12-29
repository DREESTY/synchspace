'use client';

import type { ReactNode } from 'react';
import { Alert } from './alert';
import { Button } from './button';
import { Dialog } from './dialog';
import { ServerButton } from './server-action';

/** Yes/no confirmation; stays open (and undismissable) while `busy`, shows `error` inline. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = 'danger',
  busy = false,
  error,
  onConfirm,
  children,
  confirmDisabled = false,
  needsServer = true,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  busy?: boolean;
  error?: string | null | undefined;
  onConfirm: () => void;
  children?: ReactNode;
  confirmDisabled?: boolean;
  /** What it confirms is done by the server, so it can't be confirmed offline (the default). */
  needsServer?: boolean;
}) {
  const Confirm = needsServer ? ServerButton : Button;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Confirm variant={tone} onClick={onConfirm} loading={busy} disabled={confirmDisabled}>
            {confirmLabel}
          </Confirm>
        </>
      }
    >
      {(error || children) && (
        <div className="space-y-4">
          {error && <Alert tone="error">{error}</Alert>}
          {children}
        </div>
      )}
    </Dialog>
  );
}
