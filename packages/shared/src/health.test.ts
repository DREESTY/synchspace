import { describe, expect, it } from 'vitest';
import { aggregateStatus, ServiceHealth } from './health.js';

describe('aggregateStatus', () => {
  it('is UP only when every check is UP', () => {
    expect(aggregateStatus({ postgres: 'UP', redis: 'UP' })).toBe('UP');
    expect(aggregateStatus({ postgres: 'UP', redis: 'DOWN' })).toBe('DOWN');
  });
});

describe('ServiceHealth', () => {
  it('parses the backend health body', () => {
    const parsed = ServiceHealth.parse({
      service: 'backend',
      status: 'UP',
      time: '2026-12-10T00:00:00Z',
    });
    expect(parsed.status).toBe('UP');
  });

  it('rejects unknown statuses', () => {
    expect(ServiceHealth.safeParse({ service: 'x', status: 'MAYBE', time: 't' }).success).toBe(
      false,
    );
  });
});
