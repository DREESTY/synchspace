export interface FieldError {
  field: string;
  message: string;
}

/** An RFC 9457 problem response from the API, or a network failure (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly errors: FieldError[] = [],
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(detail);
    this.name = 'ApiError';
  }

  static network(): ApiError {
    return new ApiError(
      0,
      'NETWORK_ERROR',
      "We couldn't reach SyncSpace. Check your connection and try again.",
    );
  }

  /** Refused here, without asking: the app is offline (Phase 6 M3). */
  static offline(): ApiError {
    return new ApiError(
      0,
      'OFFLINE',
      "You're offline. This needs a connection to the server: try again once you're back online.",
    );
  }

  /** The session ended or changed user while the request was on its way: its answer is dropped. */
  static sessionChanged(): ApiError {
    return new ApiError(0, 'SESSION_CHANGED', 'Your session changed before this finished.');
  }

  static async fromResponse(res: Response): Promise<ApiError> {
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      // non-JSON error body
    }
    const retryAfter = Number(res.headers.get('Retry-After'));
    return new ApiError(
      res.status,
      typeof body.code === 'string' ? body.code : `HTTP_${res.status}`,
      typeof body.detail === 'string' ? body.detail : 'Something went wrong. Please try again.',
      Array.isArray(body.errors) ? (body.errors as FieldError[]) : [],
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
    );
  }
}

const PASSWORD_MESSAGES: Record<string, string> = {
  PASSWORD_TOO_SHORT: 'Use at least 12 characters',
  PASSWORD_TOO_LONG: 'Use at most 128 characters',
  PASSWORD_TOO_COMMON: 'This password is too common or easy to guess',
  PASSWORD_CONTAINS_PERSONAL_INFO: "Don't include your name, username or email",
  PASSWORD_UNCHANGED: 'Choose a password different from your current one',
};

/** Human message for a server field error code (falls back to the server's text). */
export function fieldMessage(message: string): string {
  return (
    PASSWORD_MESSAGES[message] ??
    {
      USERNAME_TAKEN: 'That username is already taken',
      INVALID_CURRENT_PASSWORD: 'Your current password is incorrect',
      SAME_EMAIL: "That's already your email address",
    }[message] ??
    message
  );
}

function minutes(seconds: number): string {
  const m = Math.ceil(seconds / 60);
  return m <= 1 ? 'a minute' : `${m} minutes`;
}

/** Banner text for an API error. */
export function errorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Please try again.';
  switch (err.code) {
    case 'RATE_LIMITED':
      return err.retryAfterSeconds
        ? `Too many attempts. Please wait ${minutes(err.retryAfterSeconds)} and try again.`
        : 'Too many attempts. Please wait a little and try again.';
    case 'INVALID_CREDENTIALS':
      return 'Incorrect email or password.';
    case 'NETWORK_ERROR':
    case 'OFFLINE':
    case 'SESSION_CHANGED':
      return err.detail;
    default:
      return err.status >= 500 ? 'Something went wrong on our side. Please try again.' : err.detail;
  }
}
