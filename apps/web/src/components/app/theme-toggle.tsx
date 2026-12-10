'use client';

import type { Theme } from '@syncspace/shared';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from '@/components/ui/menu';
import { api } from '@/lib/api/client';
import { applyTheme, THEME_STORAGE_KEY } from '@/lib/theme';

const OPTIONS: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'LIGHT', label: 'Light', icon: Sun },
  { value: 'DARK', label: 'Dark', icon: Moon },
  { value: 'SYSTEM', label: 'System', icon: Monitor },
];

function storedTheme(): Theme {
  try {
    const t = localStorage.getItem(THEME_STORAGE_KEY);
    return t === 'LIGHT' || t === 'DARK' ? t : 'SYSTEM';
  } catch {
    return 'SYSTEM';
  }
}

/**
 * Applies instantly on this device (localStorage, read before first paint) and saves to the
 * account in the background so other devices pick it up at sign-in. A failed save keeps the
 * local choice: theme isn't worth an error.
 */
export async function saveThemePreference(theme: Theme): Promise<void> {
  const me = await api<{ version: number }>('/api/v1/me');
  await api('/api/v1/me', { method: 'PATCH', body: { theme, version: me.version } });
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>('SYSTEM');
  useEffect(() => setTheme(storedTheme()), []);
  const choose = (t: Theme) => {
    setTheme(t);
    applyTheme(t);
    saveThemePreference(t).catch(() => {});
  };
  const Current = OPTIONS.find((o) => o.value === theme)?.icon ?? Monitor;
  return (
    <Menu>
      <MenuTrigger
        className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Theme: ${theme.toLowerCase()}`}
      >
        <Current className="size-4" aria-hidden="true" />
      </MenuTrigger>
      <MenuContent className="min-w-40">
        <MenuLabel>Theme</MenuLabel>
        {OPTIONS.map(({ value, label, icon: Icon }) => (
          <MenuItem key={value} onSelect={() => choose(value)} icon={<Icon />}>
            <span className="flex-1">{label}</span>
            {theme === value && <Check className="!text-foreground" aria-label="selected" />}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
