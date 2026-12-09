import { describe, expect, it } from 'vitest';
import { safeNextPath } from './safe-redirect';

describe('safeNextPath', () => {
  it('keeps same-origin relative paths', () => {
    expect(safeNextPath('/settings/security')).toBe('/settings/security');
    expect(safeNextPath('/app?tab=1#x')).toBe('/app?tab=1#x');
  });

  it.each([
    '//evil.example',
    '/\\evil.example',
    'https://evil.example',
    'javascript:alert(1)',
    'app',
    '',
    null,
    '/\tevil',
  ])('rejects %s', (next) => {
    expect(safeNextPath(next)).toBe('/app');
  });
});
