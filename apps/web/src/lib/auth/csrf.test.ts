import { describe, expect, it } from 'vitest';
import { readCookie } from './csrf';

describe('readCookie', () => {
  it('finds a cookie among others', () => {
    expect(readCookie('ss_csrf', 'a=1; ss_csrf=abc-123_x; b=2')).toBe('abc-123_x');
    expect(readCookie('ss_csrf', 'xss_csrf=nope; a=1')).toBeNull();
    expect(readCookie('ss_csrf', '')).toBeNull();
  });
});
