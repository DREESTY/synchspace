import { describe, expect, it } from 'vitest';
import { readInviteToken, stashInviteToken } from '@/lib/workspaces/invite-token';
import { toApiFilters } from './activity';
import { resolveInviteToken } from './invite-acceptance';
import { parseDomains } from './settings/members';

const TOKEN = 'A'.repeat(43);

describe('toApiFilters', () => {
  it('turns local calendar days into a [from, to) range that covers the whole last day', () => {
    const f = toApiFilters({
      actorId: 'u1',
      category: '',
      action: '',
      from: '2026-12-01',
      to: '2026-12-03',
      order: 'ASC',
    });
    expect(f.actorId).toBe('u1');
    expect(f.order).toBe('ASC');
    expect(f.from).toBe(new Date('2026-12-01T00:00:00').toISOString());
    expect(f.to).toBe(new Date('2026-12-04T00:00:00').toISOString());
  });
  it('an exact action overrides the category; empty filters are omitted', () => {
    expect(
      toApiFilters({
        actorId: '',
        category: 'member',
        action: 'member.removed',
        from: '',
        to: '',
        order: 'DESC',
      }),
    ).toEqual({
      order: 'DESC',
      actions: ['member.removed'],
    });
    expect(
      toApiFilters({
        actorId: '',
        category: 'member',
        action: '',
        from: '',
        to: '',
        order: 'DESC',
      }),
    ).toEqual({
      order: 'DESC',
      category: 'member',
    });
  });
});

describe('resolveInviteToken', () => {
  it('a token in the link wins and is kept for the return from sign-in', () => {
    stashInviteToken('B'.repeat(43));
    expect(resolveInviteToken(TOKEN)).toBe(TOKEN);
    expect(readInviteToken()).toBe(TOKEN);
  });
  it('a malformed link is invalid even if an older token is stashed', () => {
    stashInviteToken(TOKEN);
    expect(resolveInviteToken('')).toBeNull();
  });
  it('without a link, the stashed token is used', () => {
    expect(resolveInviteToken(null)).toBeNull();
    stashInviteToken(TOKEN);
    expect(resolveInviteToken(null)).toBe(TOKEN);
  });
});

describe('parseDomains', () => {
  it('normalises, de-duplicates and flags invalid entries', () => {
    expect(parseDomains('Acme.com, @acme.com\nbad_domain  sub.example.org')).toEqual({
      domains: ['acme.com', 'bad_domain', 'sub.example.org'],
      invalid: ['bad_domain'],
    });
    expect(parseDomains('  ')).toEqual({ domains: [], invalid: [] });
  });
});
