'use client';

import { useEffect, useRef, useState } from 'react';
import { blockedProps } from '@/components/ui/server-action';
import { useToast } from '@/components/ui/toast';
import type { DocumentDetail, WorkspaceDetail } from '@/lib/api/types';
import { documentErrorMessage } from '@/lib/documents/errors';
import { useUpdateDocument } from '@/lib/documents/hooks';
import { useServerReady } from '@/lib/net/connectivity';

/**
 * The page title, edited in place by people who can edit the page. It is page metadata (REST, M2,
 * with the page's version), not part of the collaborative body. Enter or leaving the field saves;
 * Escape puts the saved title back. A refusal (e.g. someone renamed it meanwhile) is shown and the
 * latest title loaded.
 */
export function PageTitle({ ws, page }: { ws: WorkspaceDetail; page: DocumentDetail }) {
  const [value, setValue] = useState(page.title);
  const update = useUpdateDocument(ws.id);
  const { toast } = useToast();
  const ready = useServerReady();
  const editing = useRef(false);
  const cancelled = useRef(false);

  // Follow the stored title (a rename elsewhere) unless the user is typing.
  useEffect(() => {
    if (!editing.current) setValue(page.title);
  }, [page.title]);

  const save = () => {
    editing.current = false;
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    const title = value.trim();
    if (title === page.title) return setValue(page.title);
    update.mutate(
      { id: page.id, title, version: page.version },
      {
        onError: (e) => {
          setValue(page.title);
          toast({
            tone: 'error',
            title: "Couldn't rename the page",
            description: documentErrorMessage(e),
          });
        },
      },
    );
  };

  return (
    <input
      aria-label="Page title"
      readOnly={!ready} // the title is saved by the server only, unlike the page's text
      {...(ready ? {} : blockedProps)}
      value={value}
      maxLength={200}
      placeholder="Untitled"
      onFocus={() => (editing.current = true)}
      onChange={(e) => setValue(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          cancelled.current = true;
          setValue(page.title);
          e.currentTarget.blur();
        }
      }}
      className="-mx-1 min-w-0 flex-1 truncate rounded-md bg-transparent px-1 outline-none placeholder:text-muted-foreground/60 hover:bg-muted/60 focus-visible:bg-transparent focus-visible:ring-2 focus-visible:ring-ring"
    />
  );
}
