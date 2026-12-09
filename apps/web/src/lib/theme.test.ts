import { describe, expect, it } from 'vitest';
import { THEME_BOOT_SCRIPT, THEME_STORAGE_KEY, applyTheme } from './theme';

describe('theme', () => {
  it('applies and remembers the preference, and the boot script restores it', () => {
    const root = document.documentElement;
    applyTheme('DARK', root);
    expect(root.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('DARK');

    root.className = '';
    new Function(THEME_BOOT_SCRIPT)();
    expect(root.classList.contains('dark')).toBe(true);

    applyTheme('SYSTEM', root);
    expect(root.className).toBe('');
  });
});
