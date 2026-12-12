/**
 * Text and highlight colours are a fixed palette, stored by name ("red"), never as CSS.
 *
 * TipTap's own colour extensions keep any CSS value they are given and write it into a `style`
 * attribute. A pasted `color: url(https://tracker…)`, or a value another client writes straight
 * into Yjs, would then reach every reader. Here only palette names are accepted on paste and only
 * palette names are rendered; the web app maps them to theme-aware colours in CSS
 * (`[data-text-color="red"]`), so dark mode gets readable colours too.
 */
export interface PaletteColor {
  /** Stored value and `data-*` attribute value. */
  name: string;
  label: string;
  /** Reference colour (light theme), used to recognise pasted colours and in tests. */
  hex: string;
}

export const TEXT_COLORS: readonly PaletteColor[] = [
  { name: 'gray', label: 'Gray', hex: '#6b7280' },
  { name: 'red', label: 'Red', hex: '#dc2626' },
  { name: 'orange', label: 'Orange', hex: '#ea580c' },
  { name: 'yellow', label: 'Yellow', hex: '#ca8a04' },
  { name: 'green', label: 'Green', hex: '#16a34a' },
  { name: 'blue', label: 'Blue', hex: '#2563eb' },
  { name: 'purple', label: 'Purple', hex: '#9333ea' },
  { name: 'pink', label: 'Pink', hex: '#db2777' },
];

export const HIGHLIGHT_COLORS: readonly PaletteColor[] = [
  { name: 'yellow', label: 'Yellow', hex: '#fef08a' },
  { name: 'green', label: 'Green', hex: '#bbf7d0' },
  { name: 'blue', label: 'Blue', hex: '#bfdbfe' },
  { name: 'purple', label: 'Purple', hex: '#e9d5ff' },
  { name: 'pink', label: 'Pink', hex: '#fbcfe8' },
  { name: 'red', label: 'Red', hex: '#fecaca' },
  { name: 'gray', label: 'Gray', hex: '#e5e7eb' },
];

function normalise(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

function rgbToHex(value: string): string | null {
  const m = /^rgba?\((\d{1,3}),(\d{1,3}),(\d{1,3})(?:,[\d.]+)?\)$/.exec(value);
  if (!m) return null;
  const parts = m.slice(1, 4).map((n) => Number(n));
  if (parts.some((n) => n > 255)) return null;
  return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The palette name for a stored or pasted value, or `null`. Accepts a palette name ("red") or the
 * palette's own colour as hex or `rgb()` (what copying from this editor produces). Anything else
 * (other colours, `url()`, `var()`, expressions) is dropped.
 */
export function paletteName(
  palette: readonly PaletteColor[],
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const v = normalise(value);
  const byName = palette.find((c) => c.name === v);
  if (byName) return byName.name;
  const hex = v.startsWith('#') ? v : rgbToHex(v);
  return palette.find((c) => c.hex === hex)?.name ?? null;
}
