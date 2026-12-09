import { afterEach, describe, expect, it } from 'vitest';
import { takeFragmentToken } from './fragment-token';

const TOKEN = 'A'.repeat(43);

describe('takeFragmentToken', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('returns the token and removes it from the address bar', () => {
    window.history.replaceState(null, '', `/verify-email?x=1#token=${TOKEN}`);
    expect(takeFragmentToken()).toBe(TOKEN);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname + window.location.search).toBe('/verify-email?x=1');
  });

  it('distinguishes a missing token from a malformed one', () => {
    window.history.replaceState(null, '', '/verify-email');
    expect(takeFragmentToken()).toBeNull();
    window.history.replaceState(null, '', '/verify-email#token=<script>');
    expect(takeFragmentToken()).toBe('');
  });
});
