import { expect, test } from '../support/fixtures';

/**
 * Regression: per-IP limits must not be bypassable by sending a different X-Forwarded-For on
 * every request (the web proxy strips client-supplied forwarding headers). Uses the
 * resend-verification per-IP limit (20/hour), which no other e2e test touches.
 */
test('spoofed X-Forwarded-For does not escape per-IP rate limits', async ({ request }) => {
  const statuses: number[] = [];
  for (let i = 1; i <= 21; i++) {
    const res = await request.post('/api/v1/auth/resend-verification', {
      headers: {
        'X-Forwarded-For': `203.0.113.${i}`,
        'X-Real-IP': `203.0.113.${i}`,
        Forwarded: `for=203.0.113.${i}`,
      },
      data: { email: `nobody-${i}-${Date.now()}@example.com` },
    });
    statuses.push(res.status());
  }
  expect(statuses.slice(0, 20).every((s) => s === 202)).toBe(true);
  expect(statuses[20]).toBe(429);
});
