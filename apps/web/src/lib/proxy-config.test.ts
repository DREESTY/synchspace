import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

/**
 * The same-origin proxy forwards the public API only. The collab server's private channel
 * (/internal/**, service token) must never be reachable through it; e2e/tests/collab.spec.ts checks
 * the running app too.
 */
describe('Next.js proxy', () => {
  it('rewrites /api/** to the backend and nothing else', async () => {
    const rewrites = await nextConfig.rewrites!();
    const list = Array.isArray(rewrites)
      ? rewrites
      : [
          ...(rewrites.beforeFiles ?? []),
          ...(rewrites.afterFiles ?? []),
          ...(rewrites.fallback ?? []),
        ];
    expect(list.length).toBeGreaterThan(0);
    for (const r of list) {
      expect(r.source.startsWith('/api/')).toBe(true);
      expect(r.destination).toMatch(/\/api\/:path\*$/);
      expect(r.source).not.toContain('internal');
    }
  });
});
