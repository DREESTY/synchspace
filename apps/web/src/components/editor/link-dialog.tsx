'use client';

import type { Editor } from '@tiptap/core';
import { useState } from 'react';
import { safeHref } from '@syncspace/shared/editor';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

/**
 * Add, change or remove the link on the selection. Only http, https and mailto links are accepted
 * (`safeHref`, the same check the schema applies on paste and render); a bare "example.com"
 * becomes https://example.com.
 */
export function LinkDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const current = (editor.getAttributes('link').href as string | undefined) ?? '';
  const [value, setValue] = useState(current);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    onClose();
    editor.commands.focus();
  };

  const save = () => {
    const href = safeHref(value);
    if (!href) {
      setError('Use a web address (https://…) or an email link (mailto:…).');
      return;
    }
    const chain = editor.chain().focus().extendMarkRange('link');
    if (editor.state.selection.empty && !editor.isActive('link')) {
      // Nothing selected: insert the address itself as the link text.
      chain
        .insertContent({
          type: 'text',
          text: value.trim(),
          marks: [{ type: 'link', attrs: { href } }],
        })
        .run();
    } else {
      chain.setLink({ href }).run();
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      title={current ? 'Edit link' : 'Add link'}
      footer={
        <>
          {current && (
            <Button
              variant="ghost"
              className="mr-auto"
              onClick={() => {
                editor.chain().focus().extendMarkRange('link').unsetLink().run();
                onClose();
              }}
            >
              Remove link
            </Button>
          )}
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="link-form">
            Save
          </Button>
        </>
      }
    >
      <form
        id="link-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field label="Link" error={error ?? undefined}>
          <Input
            autoFocus
            inputMode="url"
            placeholder="https://example.com"
            value={value}
            aria-invalid={!!error}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
          />
        </Field>
      </form>
    </Dialog>
  );
}
