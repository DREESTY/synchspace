import { z } from 'zod';

export type Access = 'VIEW' | 'COMMENT' | 'EDIT' | 'MANAGE';
export type Purpose = 'CONNECT' | 'RECHECK';

/** What the backend granted for one room. */
export interface Grant {
  userId: string;
  sessionId: string;
  workspaceId: string;
  documentId: string;
  access: Access;
  readOnly: boolean;
  /** Epoch ms. */
  tokenExpiresAt: number;
}

export type AuthorizeResult =
  | { kind: 'granted'; grant: Grant }
  /** The token, its session or its token version is no longer valid. */
  | { kind: 'unauthenticated' }
  /** No access, whatever the reason (never distinguished: a room name reveals nothing). */
  | { kind: 'not_found' };

/** The backend could not give an answer (down, timeout, 5xx, refused our service token). */
export class BackendUnavailableError extends Error {}

export interface AuthorizeInput {
  workspaceId: string;
  documentId: string;
  accessToken: string;
  purpose: Purpose;
}

export interface Authorizer {
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
}

const GrantBody = z.object({
  userId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  documentId: z.string(),
  access: z.enum(['VIEW', 'COMMENT', 'EDIT', 'MANAGE']),
  readOnly: z.boolean(),
  tokenExpiresAt: z.string(),
});

/**
 * The backend's private channel: `POST {backend}/internal/collab/authorize` with the service token.
 * The token is the user's access token as the client presented it; the backend decides.
 */
export class HttpAuthorizer implements Authorizer {
  constructor(
    private readonly backendUrl: string,
    private readonly serviceToken: string,
    private readonly timeoutMs = 5_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(new URL('/internal/collab/authorize', this.backendUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Collab-Service-Token': this.serviceToken,
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new BackendUnavailableError(`authorize request failed: ${(e as Error).message}`);
    }
    if (res.status === 200) {
      const parsed = GrantBody.safeParse(await res.json().catch(() => null));
      if (!parsed.success) throw new BackendUnavailableError('authorize: malformed response');
      const g = parsed.data;
      // The answer must be about exactly the room that was asked for.
      if (g.workspaceId !== input.workspaceId || g.documentId !== input.documentId) {
        return { kind: 'not_found' };
      }
      const expires = Date.parse(g.tokenExpiresAt);
      if (Number.isNaN(expires)) throw new BackendUnavailableError('authorize: bad expiry');
      return { kind: 'granted', grant: { ...g, tokenExpiresAt: expires } };
    }
    const problem = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (res.status === 401 && problem?.code === 'INVALID_ACCESS_TOKEN')
      return { kind: 'unauthenticated' };
    if (res.status === 404 || res.status === 400) return { kind: 'not_found' };
    // 401 UNAUTHENTICATED here means our own service token was refused: a configuration error.
    throw new BackendUnavailableError(
      `authorize: HTTP ${res.status} ${String(problem?.code ?? '')}`,
    );
  }
}
