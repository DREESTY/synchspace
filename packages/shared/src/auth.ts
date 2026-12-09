import { z } from 'zod';

/**
 * Client-side validation mirroring the backend rules (AuthDtos / PasswordPolicy).
 * The server remains authoritative; these give immediate, accessible feedback.
 */

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;
export const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,30}$/;

/** Length in Unicode code points, as the server counts it. */
export const codePointLength = (s: string): number => [...s].length;

export const emailField = z
  .string()
  .trim()
  .min(1, 'Enter your email address')
  .max(254, 'Email is too long')
  .email('Enter a valid email address');

export const newPasswordField = z
  .string()
  .refine((p) => codePointLength(p) >= PASSWORD_MIN, `Use at least ${PASSWORD_MIN} characters`)
  .refine((p) => codePointLength(p) <= PASSWORD_MAX, `Use at most ${PASSWORD_MAX} characters`);

export const usernameField = z
  .string()
  .trim()
  .regex(USERNAME_PATTERN, '3–30 letters, numbers or underscores');

export const fullNameField = z
  .string()
  .trim()
  .min(1, 'Enter your name')
  .max(100, 'Name is too long');

export const registerSchema = z.object({
  fullName: fullNameField,
  username: usernameField,
  email: emailField,
  password: newPasswordField,
  acceptTerms: z.literal(true, { error: 'You must accept the terms to continue' }),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1, 'Enter your password').max(512),
  rememberMe: z.boolean(),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const emailOnlySchema = z.object({ email: emailField });
export type EmailOnlyInput = z.infer<typeof emailOnlySchema>;

export const resetPasswordSchema = z
  .object({ newPassword: newPasswordField, confirmPassword: z.string() })
  .refine((v) => v.newPassword === v.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password'),
    newPassword: newPasswordField,
    confirmPassword: z.string(),
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  })
  .refine((v) => v.newPassword !== v.currentPassword, {
    path: ['newPassword'],
    message: 'Choose a password different from your current one',
  });
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const changeEmailSchema = z.object({
  newEmail: emailField,
  password: z.string().min(1, 'Enter your password to confirm'),
});
export type ChangeEmailInput = z.infer<typeof changeEmailSchema>;

export const themeSchema = z.enum(['SYSTEM', 'LIGHT', 'DARK']);
export type Theme = z.infer<typeof themeSchema>;

export const profileSchema = z.object({
  fullName: fullNameField,
  username: usernameField,
  timezone: z.string().min(1, 'Choose a time zone').max(64),
  theme: themeSchema,
});
export type ProfileInput = z.infer<typeof profileSchema>;

/** API shapes (subset of the OpenAPI types, kept here for runtime-free sharing). */
export interface UserSummary {
  id: string;
  email: string;
  username: string;
  fullName: string;
  emailVerified: boolean;
}

export interface AuthResponse {
  accessToken: string;
  expiresAt: string;
  user: UserSummary;
}

export interface MeResponse extends UserSummary {
  timezone: string;
  theme: Theme;
  createdAt: string;
  version: number;
}

export interface SessionView {
  id: string;
  userAgent: string | null;
  rememberMe: boolean;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

/**
 * Rough strength hint for the UI (not a policy). 0–4.
 * Rewards length and variety; the server's checks still decide.
 */
export function passwordStrength(password: string): 0 | 1 | 2 | 3 | 4 {
  const len = codePointLength(password);
  if (len === 0) return 0;
  let score = 0;
  if (len >= PASSWORD_MIN) score++;
  if (len >= 16) score++;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) =>
    r.test(password),
  ).length;
  if (classes >= 2) score++;
  if (classes >= 3 || len >= 20) score++;
  if (len < PASSWORD_MIN) return 1;
  return Math.min(4, score) as 0 | 1 | 2 | 3 | 4;
}
