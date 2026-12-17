import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SourceStep } from '../../src/auth/authorizer.js';

export const ISSUER = 'https://syncspace.test';
export const AUDIENCE = 'syncspace-test';
export const SERVICE_TOKEN = 'test-service-token-0123456789-abcdef';

type Access = 'VIEW' | 'COMMENT' | 'EDIT' | 'MANAGE';

interface SigningKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

function newKey(kid: string = randomUUID()): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, publicKey };
}

export interface TokenOptions {
  ttlSeconds?: number;
  issuer?: string;
  audience?: string;
  key?: SigningKey;
  kid?: string;
  sessionId?: string;
  alg?: string;
}

export interface AuthorizeCall {
  workspaceId: string;
  documentId: string;
  userId: string | undefined;
  purpose: string;
  /** When the call arrived (`performance.now()`), for rates (load harness, Phase 5 M6). */
  at: number;
}

/**
 * Stands in for the backend's two collab-facing endpoints, with the documented contract
 * (docs/ARCHITECTURE.md §4): `GET /.well-known/jwks.json` and `POST /internal/collab/authorize`.
 * The real endpoint is tested in the backend (CollabAuthorizeIntegrationTest) and end to end in
 * e2e/tests/collab.spec.ts; here the test controls the answers: access per (user, document), revoked
 * sessions, an unreachable backend, and a gate that holds answers to stage races.
 */
export class FakeBackend {
  private server: Server | undefined;
  url = '';
  keys: SigningKey[] = [newKey()];
  readonly access = new Map<string, Access>();
  readonly documents = new Map<string, string>(); // documentId -> workspaceId
  readonly revokedSessions = new Set<string>();
  readonly calls: AuthorizeCall[] = [];
  jwksFetches = 0;
  /** 'down': authorize answers 503 (and JWKS too, if `jwksDown`). */
  down = false;
  jwksDown = false;
  /** While set, authorize answers wait for it (staging races). */
  gate: Promise<void> | undefined;
  /** Runs before each answer is computed (after the gate), with the call's index. */
  beforeAnswer: ((call: AuthorizeCall, index: number) => void) | undefined;
  /** Content sources per page (M8); a page without one answers a single NONE step. */
  readonly sources = new Map<string, SourceStep[]>();
  readonly initialContentCalls: { documentId: string; userId: string | undefined }[] = [];
  /** 'down': initial-content answers 503. */
  initialContentDown = false;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  /** A gate the next authorize answers wait on; call the returned function to release it. */
  hold(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>((r) => (release = r));
    return () => {
      this.gate = undefined;
      release();
    };
  }

  document(workspaceId: string, documentId: string): void {
    this.documents.set(documentId, workspaceId);
  }

  setAccess(userId: string, documentId: string, access: Access | null): void {
    const k = `${userId}:${documentId}`;
    if (access) this.access.set(k, access);
    else this.access.delete(k);
  }

  rotate(): SigningKey {
    const k = newKey();
    this.keys = [k, ...this.keys];
    return k;
  }

  token(userId: string, opts: TokenOptions = {}): string {
    const key = opts.key ?? this.keys[0]!;
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: opts.alg ?? 'RS256', kid: opts.kid ?? key.kid, typ: 'JWT' };
    const payload = {
      iss: opts.issuer ?? ISSUER,
      aud: [opts.audience ?? AUDIENCE],
      sub: userId,
      sid: opts.sessionId ?? randomUUID(),
      ver: 0,
      iat: now,
      nbf: now,
      exp: now + (opts.ttlSeconds ?? 900),
      jti: randomUUID(),
    };
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const signingInput = `${enc(header)}.${enc(payload)}`;
    const signature = sign('RSA-SHA256', Buffer.from(signingInput), key.privateKey).toString(
      'base64url',
    );
    return `${signingInput}.${signature}`;
  }

  /** A key the backend does not publish (for bad-signature tests). */
  static foreignKey(kid?: string): SigningKey {
    return newKey(kid);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/.well-known/jwks.json') {
      this.jwksFetches++;
      if (this.jwksDown) return send(503);
      return send(200, {
        keys: this.keys.map((k) => ({
          ...k.publicKey.export({ format: 'jwk' }),
          kid: k.kid,
          use: 'sig',
          alg: 'RS256',
        })),
      });
    }
    if (req.method === 'POST' && req.url === '/internal/collab/initial-content') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.headers['x-collab-service-token'] !== SERVICE_TOKEN) {
        return send(401, { code: 'UNAUTHENTICATED' });
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        workspaceId: string;
        documentId: string;
        accessToken: string;
      };
      const claims = decode(body.accessToken);
      this.initialContentCalls.push({ documentId: body.documentId, userId: claims?.sub });
      if (this.initialContentDown) return send(503, { code: 'UNAVAILABLE' });
      if (!claims || claims.exp * 1000 < Date.now() || this.revokedSessions.has(claims.sid)) {
        return send(401, { code: 'INVALID_ACCESS_TOKEN' });
      }
      const access = this.access.get(`${claims.sub}:${body.documentId}`);
      if (!access || this.documents.get(body.documentId) !== body.workspaceId) {
        return send(404, { code: 'DOCUMENT_NOT_FOUND' });
      }
      const steps = this.sources.get(body.documentId) ?? [
        {
          documentId: body.documentId,
          type: 'NONE',
          templateKey: null,
          sourceId: null,
          allowed: false,
          attachments: {},
        },
      ];
      // Like the backend (default-property-inclusion: non_null): null fields are left out.
      const omitNulls = (s: SourceStep) =>
        Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null));
      return send(200, { steps: steps.map(omitNulls) });
    }
    if (req.method === 'POST' && req.url === '/internal/collab/authorize') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.headers['x-collab-service-token'] !== SERVICE_TOKEN) {
        return send(401, { code: 'UNAUTHENTICATED' });
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        workspaceId: string;
        documentId: string;
        accessToken: string;
        purpose: string;
      };
      const claims = decode(body.accessToken);
      const call = {
        workspaceId: body.workspaceId,
        documentId: body.documentId,
        userId: claims?.sub,
        purpose: body.purpose,
        at: performance.now(),
      };
      const index = this.calls.push(call) - 1;
      if (this.gate) await this.gate;
      this.beforeAnswer?.(call, index);
      if (this.down) return send(503, { code: 'UNAVAILABLE' });
      if (!claims || claims.exp * 1000 < Date.now() || this.revokedSessions.has(claims.sid)) {
        return send(401, { code: 'INVALID_ACCESS_TOKEN' });
      }
      const access = this.access.get(`${claims.sub}:${body.documentId}`);
      if (!access || this.documents.get(body.documentId) !== body.workspaceId) {
        return send(404, { code: 'DOCUMENT_NOT_FOUND' });
      }
      return send(200, {
        userId: claims.sub,
        sessionId: claims.sid,
        workspaceId: body.workspaceId,
        documentId: body.documentId,
        access,
        readOnly: access === 'VIEW' || access === 'COMMENT',
        tokenExpiresAt: new Date(claims.exp * 1000).toISOString(),
      });
    }
    send(404);
  }
}

/** The fake trusts its own tokens' payloads (the collab server verified the signature already). */
function decode(token: string): { sub: string; sid: string; exp: number } | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as {
      sub: string;
      sid: string;
      exp: number;
    };
    return payload;
  } catch {
    return null;
  }
}
