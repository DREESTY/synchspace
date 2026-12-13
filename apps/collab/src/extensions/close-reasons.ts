/**
 * Why the server refused or closed a document connection. The reason string reaches the client
 * (Hocuspocus "permission denied" or "close" message); the code is used when the whole socket is
 * closed and in logs and metrics. Documented in docs/ARCHITECTURE.md §4.
 */
export const CLOSE_CODES = {
  /** No valid token, or its session / token version is no longer valid. */
  unauthenticated: 4401,
  /** The access token expired and no fresh one was presented in time. */
  'token-expired': 4401,
  /** Access was revoked while the connection was open. */
  'access-revoked': 4403,
  /** No such room for this user (never distinguished from "no access"). */
  'not-found': 4404,
  /** The document was deleted (purged) while open. */
  'document-deleted': 4404,
  /** An update, or the document, exceeds the configured size limit. */
  'too-large': 4413,
  /** An update broke the content rules (M8): it was not applied, stored or relayed. */
  'invalid-content': 4422,
  /** The backend or the database could not answer; try again later. */
  unavailable: 4503,
} as const;

export type CloseReason = keyof typeof CLOSE_CODES;

/**
 * Thrown from hooks to refuse a connection or a message. Deliberately not an Error: Hocuspocus
 * logs hook errors that have a message, and a refusal is not an error.
 */
export interface Refusal {
  code: number;
  reason: CloseReason;
}

export function refusal(reason: CloseReason): Refusal {
  return { code: CLOSE_CODES[reason], reason };
}
