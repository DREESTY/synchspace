import { describe, expect, it } from 'vitest';
import {
  changePasswordSchema,
  loginSchema,
  passwordStrength,
  registerSchema,
  resetPasswordSchema,
} from './auth.js';

const valid = {
  fullName: 'Ada Lovelace',
  username: 'ada_l',
  email: 'ada@example.com',
  password: 'violet tractor glimmer',
  acceptTerms: true as const,
};

describe('registerSchema', () => {
  it('accepts a valid registration and trims fields', () => {
    const r = registerSchema.parse({ ...valid, email: '  ada@example.com ', fullName: ' Ada ' });
    expect(r.email).toBe('ada@example.com');
    expect(r.fullName).toBe('Ada');
  });

  it('reports each invalid field', () => {
    const r = registerSchema.safeParse({
      fullName: '',
      username: 'a b',
      email: 'nope',
      password: 'short',
      acceptTerms: false,
    });
    expect(r.success).toBe(false);
    const fields = r.error!.issues.map((i) => i.path[0]);
    expect(fields).toEqual(
      expect.arrayContaining(['fullName', 'username', 'email', 'password', 'acceptTerms']),
    );
  });

  it('counts password length in code points like the server', () => {
    expect(registerSchema.safeParse({ ...valid, password: '🔒'.repeat(11) }).success).toBe(false);
    expect(registerSchema.safeParse({ ...valid, password: '🔒'.repeat(12) }).success).toBe(true);
  });
});

describe('password confirmation', () => {
  it('requires matching confirmation on reset', () => {
    const r = resetPasswordSchema.safeParse({
      newPassword: 'violet tractor glimmer',
      confirmPassword: 'violet tractor glimmeR',
    });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.path).toEqual(['confirmPassword']);
  });

  it('rejects reusing the current password', () => {
    const r = changePasswordSchema.safeParse({
      currentPassword: 'violet tractor glimmer',
      newPassword: 'violet tractor glimmer',
      confirmPassword: 'violet tractor glimmer',
    });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path[0])).toContain('newPassword');
  });
});

describe('loginSchema', () => {
  it('does not apply the new-password policy to login', () => {
    expect(
      loginSchema.safeParse({ email: 'a@b.co', password: 'x', rememberMe: false }).success,
    ).toBe(true);
  });
});

describe('passwordStrength', () => {
  it('scores short passwords low and long varied ones high', () => {
    expect(passwordStrength('')).toBe(0);
    expect(passwordStrength('abc')).toBe(1);
    expect(passwordStrength('violet tractor glimmer')).toBeGreaterThanOrEqual(3);
  });
});
