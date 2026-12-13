import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Dialog } from './dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from './menu';

/** A dialog opened from state, the way the app opens them (no Radix Trigger). */
function FromButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Share
      </button>
      {open && <Dialog open onOpenChange={setOpen} title="Share it" />}
    </>
  );
}

function FromMenu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Menu>
        <MenuTrigger>Actions</MenuTrigger>
        <MenuContent>
          <MenuItem onSelect={() => setOpen(true)}>Rename</MenuItem>
        </MenuContent>
      </Menu>
      <Dialog open={open} onOpenChange={setOpen} title="Rename it" />
    </>
  );
}

describe('Dialog focus', () => {
  it('gives focus back to the button that opened it', async () => {
    const user = userEvent.setup();
    render(<FromButton />);
    const share = screen.getByRole('button', { name: 'Share' });
    share.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Share it' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitForFocus(share);
  });

  it('gives focus back to the menu button when a menu item opened it', async () => {
    const user = userEvent.setup();
    render(<FromMenu />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(await screen.findByRole('dialog', { name: 'Rename it' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitForFocus(trigger);
  });
});

async function waitForFocus(el: HTMLElement) {
  await waitFor(() => expect(document.activeElement).toBe(el));
}
