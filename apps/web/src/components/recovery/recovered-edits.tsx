'use client';

import { Check, Copy } from 'lucide-react';
import { Fragment, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { plainText, type RecoveredContent, type RefusalReason } from '@/lib/local/refused';

/** Why edits were set aside, as a sentence of its own. */
export const REFUSAL_TEXT: Record<RefusalReason, string> = {
  'access-revoked': 'Your access to this page was removed before these edits reached the server.',
  'not-found':
    'This page was deleted, or your access to it was removed, before these edits reached the server.',
  'document-deleted': 'This page was deleted before these edits reached the server.',
  'too-large': 'The server refused these edits: they put the page over its size limit.',
  'invalid-content': 'The server refused these edits: they hold something it can’t store safely.',
  'read-only': 'Your access changed to view only before these edits reached the server.',
  unverified:
    'This device couldn’t check whether these edits had been refused before, so they were not sent.',
  unreadable:
    'This device’s copy of the page was damaged. What could be read of your edits is here.',
};

/**
 * The user's own text from edits the server never took (Phase 6 M4). Drawn unlike a page, and
 * labelled, so it can't be taken for one. Plain text only: nothing in it is interpreted.
 */
export function RecoveredEdits({ content }: { content: RecoveredContent }) {
  const text = plainText(content);
  const box = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('yes');
    } catch {
      // No clipboard permission: select it, so the usual shortcut works.
      if (box.current) window.getSelection()?.selectAllChildren(box.current);
      setCopied('failed');
    }
  };

  return (
    <div className="rounded-lg border-2 border-dashed border-warning/50 bg-warning/5 text-left">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-dashed border-warning/50 px-3 py-2">
        <p className="text-xs font-medium text-foreground">
          Your unsaved text. Not part of the page.
        </p>
        {text && (
          <Button variant="secondary" size="sm" onClick={() => void copy()}>
            {copied === 'yes' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copied === 'yes' ? 'Copied' : 'Copy text'}
          </Button>
        )}
      </div>
      {text ? (
        <div
          ref={box}
          role="region"
          aria-label="Your unsaved text"
          tabIndex={0}
          className="max-h-72 space-y-2 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {content.blocks.map((b, i) => (
            <p key={i}>
              {b.runs.map((run, j) => (
                <Fragment key={j}>
                  {j > 0 && ' … '}
                  {run}
                </Fragment>
              ))}
            </p>
          ))}
        </div>
      ) : (
        <p className="px-3 py-2.5 text-sm text-muted-foreground">
          {content.removed
            ? 'These edits only removed text, so there is nothing to copy.'
            : 'These edits only changed formatting, or hold no text that can be shown.'}
        </p>
      )}
      <p role="status" className="sr-only">
        {copied === 'yes' && 'Copied to the clipboard.'}
      </p>
      {copied === 'failed' && (
        <p role="alert" className="border-t border-dashed border-warning/50 px-3 py-2 text-xs">
          Your browser didn’t allow copying. The text is selected: copy it with your keyboard.
        </p>
      )}
      {text && (content.removed || !content.exact || content.blocks.some((b) => b.partial)) && (
        <p className="border-t border-dashed border-warning/50 px-3 py-2 text-xs text-muted-foreground">
          {[
            content.blocks.some((b) => b.partial) &&
              'Only what you wrote is kept, not the text of the page around it.',
            content.removed && 'These edits also removed text from the page.',
            !content.exact && 'The page wasn’t at hand, so the order may differ.',
          ]
            .filter(Boolean)
            .join(' ')}
        </p>
      )}
    </div>
  );
}
