import { ApiError, errorMessage } from '../api/errors';

/** Friendly text for workspace-API error codes; falls back to the server's own detail. */
const MESSAGES: Record<string, string> = {
  WORKSPACE_NOT_FOUND: "This workspace doesn't exist or you no longer have access to it.",
  VERSION_CONFLICT:
    'Someone else changed this just now. We loaded the latest version; review it and try again.',
  SLUG_TAKEN: 'That address is already taken',
  SLUG_RESERVED: 'That address is reserved',
  WORKSPACE_LIMIT_REACHED: 'You already own the maximum of 20 workspaces.',
  INVALID_CURRENT_PASSWORD: 'Your password is incorrect',
  CONFIRMATION_MISMATCH: "The name doesn't match the workspace name",
  OWNER_CANNOT_LEAVE: 'Transfer ownership to another member before leaving.',
  CANNOT_CHANGE_OWN_ROLE: "You can't change your own role.",
  ADMIN_IS_OWNER_ONLY: 'Only the owner can manage admins.',
  OWNER_ROLE_NOT_ASSIGNABLE: 'Use ownership transfer to make someone the owner.',
  CANNOT_REMOVE_OWNER: "The owner can't be removed.",
  CANNOT_REMOVE_SELF: 'Use “Leave workspace” to remove yourself.',
  MEMBER_NOT_FOUND: 'This person is no longer a member of the workspace.',
  ALREADY_OWNER: 'This person is already the owner.',
  NEW_OWNER_INACTIVE: "That member's account isn't active, so they can't become the owner.",
  ALREADY_MEMBER: 'This person is already a member.',
  INVITATION_PENDING: 'This address already has a pending invitation.',
  INVITATION_LIMIT_REACHED:
    'This workspace has too many pending invitations (200). Revoke some first.',
  EMAIL_DOMAIN_NOT_ALLOWED: 'This workspace only accepts invitations to certain email domains.',
  INVITE_ROLE_FORBIDDEN: "You can't invite people with that role.",
  RESEND_LIMIT_REACHED: 'This invitation has been sent the maximum of 5 times.',
  INVITATION_NOT_PENDING: 'This invitation is no longer pending.',
  INVITATION_NOT_FOUND: "This invitation link isn't valid.",
  INVITATION_EXPIRED: 'This invitation has expired. Ask for a new one.',
  INVITATION_ALREADY_USED: 'This invitation has already been used.',
  INVITATION_REVOKED: 'This invitation was revoked.',
  EMAIL_NOT_VERIFIED: 'Verify your email address first, then open the invitation again.',
  MEMBERSHIP_LIMIT_REACHED: "You've reached the limit of 100 workspaces.",
  FILE_TOO_LARGE: 'The image must be 1 MB or smaller.',
  INVALID_IMAGE: "We couldn't read that image. Use a PNG, JPEG or WebP between 16 and 4096 pixels.",
  UPLOAD_INCOMPLETE: "The upload didn't finish. Try again.",
  UPLOAD_NOT_FOUND: 'The upload expired. Try again.',
  ACCESS_DENIED: "You don't have permission to do that.",
  FORBIDDEN: "You don't have permission to do that.",
};

export function workspaceErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'RATE_LIMITED' || err.code === 'RESEND_TOO_SOON' || err.status === 0)
      return errorMessage(err);
    const m = MESSAGES[err.code];
    if (m) return m;
    if (err.status === 403) return "You don't have permission to do that.";
  }
  return errorMessage(err);
}

export function isCode(err: unknown, ...codes: string[]): boolean {
  return err instanceof ApiError && codes.includes(err.code);
}
