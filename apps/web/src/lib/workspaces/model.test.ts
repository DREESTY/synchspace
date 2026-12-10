import { describe, expect, it } from 'vitest';
import {
  assignableRoles,
  can,
  canManageMember,
  initials,
  relativeTime,
  slugFromName,
  slugProblem,
} from './model';

describe('slugFromName', () => {
  it('lowercases, strips accents and collapses separators', () => {
    expect(slugFromName('  Café Design — Team!! ')).toBe('cafe-design-team');
  });
  it('pads short and reserved names so the result is valid', () => {
    expect(slugFromName('AI')).toBe('ai-workspace');
    expect(slugFromName('Settings')).toBe('settings-workspace');
    expect(slugFromName('***')).toBe('my-workspace');
  });
  it('caps the length without a trailing hyphen', () => {
    const s = slugFromName(`${'a'.repeat(43)} b`);
    expect(s.length).toBeLessThanOrEqual(44);
    expect(s.endsWith('-')).toBe(false);
  });
  it('always yields a slug the server pattern accepts', () => {
    for (const n of ['Acme', 'Ünïcödé Teäm', '1', 'a--b', 'new'])
      expect(slugProblem(slugFromName(n))).toBeNull();
  });
});

describe('slugProblem', () => {
  it.each([
    ['ab', 'Use 3–48 characters'],
    ['a'.repeat(49), 'Use 3–48 characters'],
    ['-abc', expect.stringContaining('Lowercase')],
    ['ab--cd', expect.stringContaining('Lowercase')],
    ['Acme', expect.stringContaining('Lowercase')],
    ['invite', 'This address is reserved'],
  ])('rejects %s', (slug, problem) => {
    expect(slugProblem(slug)).toEqual(problem);
  });
  it('accepts a valid address', () => {
    expect(slugProblem('acme-design-2')).toBeNull();
  });
});

describe('role rules (UI hints mirroring the backend policy)', () => {
  it('only the owner can grant admin; nobody can assign owner', () => {
    expect(assignableRoles('OWNER')).toEqual(['ADMIN', 'EDITOR', 'VIEWER']);
    expect(assignableRoles('ADMIN')).toEqual(['EDITOR', 'VIEWER']);
    expect(assignableRoles('EDITOR')).toEqual([]);
    expect(assignableRoles('VIEWER')).toEqual([]);
  });
  it('admins cannot manage the owner, other admins or themselves', () => {
    expect(canManageMember('OWNER', { role: 'ADMIN', you: false })).toBe(true);
    expect(canManageMember('OWNER', { role: 'OWNER', you: true })).toBe(false);
    expect(canManageMember('ADMIN', { role: 'EDITOR', you: false })).toBe(true);
    expect(canManageMember('ADMIN', { role: 'ADMIN', you: false })).toBe(false);
    expect(canManageMember('ADMIN', { role: 'OWNER', you: false })).toBe(false);
    expect(canManageMember('ADMIN', { role: 'ADMIN', you: true })).toBe(false);
    expect(canManageMember('EDITOR', { role: 'VIEWER', you: false })).toBe(false);
  });
  it('can() reads the permissions the server sent', () => {
    expect(can({ permissions: ['VIEW', 'DELETE'] }, 'DELETE')).toBe(true);
    expect(can({ permissions: ['VIEW'] }, 'DELETE')).toBe(false);
    expect(can(undefined, 'VIEW')).toBe(false);
  });
});

describe('formatting', () => {
  it('initials', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('ada')).toBe('A');
    expect(initials('')).toBe('?');
  });
  it('relativeTime', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(relativeTime('2026-12-10T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2026-12-10T11:55:00Z', now)).toBe('5 minutes ago');
    expect(relativeTime('2026-12-10T09:00:00Z', now)).toBe('3 hours ago');
  });
});
