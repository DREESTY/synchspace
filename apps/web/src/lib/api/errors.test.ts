import { describe, expect, it } from 'vitest';
import { problem } from '@/test/fetch-mock';
import { ApiError, errorMessage, fieldMessage } from './errors';

describe('ApiError', () => {
  it('parses problem+json including field errors and Retry-After', async () => {
    const err = await ApiError.fromResponse(
      problem(
        429,
        'RATE_LIMITED',
        'Too many',
        { errors: [{ field: 'email', message: 'x' }] },
        { 'Retry-After': '120' },
      ),
    );
    expect(err).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterSeconds: 120 });
    expect(err.errors).toEqual([{ field: 'email', message: 'x' }]);
    expect(errorMessage(err)).toBe('Too many attempts. Please wait 2 minutes and try again.');
  });

  it('copes with non-JSON bodies and hides server error details', async () => {
    const err = await ApiError.fromResponse(new Response('<html>oops</html>', { status: 502 }));
    expect(err.code).toBe('HTTP_502');
    expect(errorMessage(err)).toBe('Something went wrong on our side. Please try again.');
    expect(errorMessage(new Error('boom'))).toBe('Something went wrong. Please try again.');
  });

  it('translates password policy codes', () => {
    expect(fieldMessage('PASSWORD_TOO_COMMON')).toMatch(/too common/);
    expect(fieldMessage('USERNAME_TAKEN')).toBe('That username is already taken');
    expect(fieldMessage('free text')).toBe('free text');
  });
});
