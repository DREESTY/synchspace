import type { Theme } from '@syncspace/shared';

/** Device-local copy of the user's theme (not sensitive) so it applies before first paint. */
export const THEME_STORAGE_KEY = 'syncspace:theme';

/** Applies the user's theme preference to <html> (SYSTEM follows the OS setting). */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  root.classList.toggle('dark', theme === 'DARK');
  root.classList.toggle('light', theme === 'LIGHT');
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    /* storage unavailable */
  }
}

/** Inline, render-blocking snippet for <head>: avoids a flash of the wrong theme on load. */
export const THEME_BOOT_SCRIPT = `try{var t=localStorage.getItem('${THEME_STORAGE_KEY}');var c=document.documentElement.classList;if(t==='DARK')c.add('dark');else if(t==='LIGHT')c.add('light')}catch(e){}`;
