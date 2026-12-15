import { z } from 'zod';
import { parseVerifyKeys, type VerifyKey } from './extensions/revocation-auth.js';

/** The development value of the shared service secret; production refuses it. */
export const DEV_SERVICE_TOKEN = 'dev-only-collab-service-token-change-me';

const int = (def: number) => z.coerce.number().int().positive().default(def);

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  COLLAB_PORT: z.coerce.number().int().nonnegative().default(1234),
  COLLAB_HOST: z.string().default('0.0.0.0'),
  // Restricted role: only the collab tables (see docs/DATABASE.md "Database roles").
  COLLAB_DATABASE_URL: z
    .string()
    .url()
    .default('postgres://syncspace_collab:syncspace_collab_dev@localhost:5433/syncspace'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // The backend: JWKS for local token checks, and the private authorization channel.
  BACKEND_URL: z.string().url().default('http://localhost:8080'),
  COLLAB_SERVICE_TOKEN: z.string().min(1).default(DEV_SERVICE_TOKEN),
  JWT_ISSUER: z.string().min(1).default('https://syncspace.local'),
  JWT_AUDIENCE: z.string().min(1).default('syncspace'),
  COLLAB_AUTHORIZE_TIMEOUT_MS: int(5_000),
  // Open connections are re-checked with the backend this often even without a revocation
  // event: the backstop if Redis loses an event. 0 disables.
  COLLAB_RECHECK_INTERVAL_MS: z.coerce.number().int().nonnegative().default(60_000),
  // A write is applied only if the user's access is known good as of this long ago (ARCHITECTURE
  // §4a). Must exceed the backend's heartbeat interval (1 s).
  COLLAB_WRITE_LEASE_MS: z.coerce.number().int().positive().default(3_000),
  // While the revocation channel is not trusted, re-check every connection this often; 0 disables.
  COLLAB_DEGRADED_RECHECK_INTERVAL_MS: z.coerce.number().int().nonnegative().default(10_000),

  // Persistence (docs/ARCHITECTURE.md §4).
  COLLAB_PERSIST_DEBOUNCE_MS: int(500),
  COLLAB_PERSIST_MAX_DEBOUNCE_MS: int(2_000),
  COLLAB_COMPACT_AFTER_UPDATES: int(500),
  COLLAB_COMPACT_AFTER_BYTES: int(1_048_576),

  // Limits.
  COLLAB_MAX_UPDATE_BYTES: int(1_048_576),
  COLLAB_MAX_DOCUMENT_BYTES: int(5_242_880),
});

export type Config = z.infer<typeof Env> & {
  /**
   * COLLAB_REVOCATION_VERIFY_KEYS: the backend's Ed25519 public keys (base64 SPKI DER, 1–2,
   * comma separated); revocation messages signed by anything else are refused. Defaults to the
   * development key outside production; production requires it and refuses the development key.
   */
  revocationVerifyKeys: VerifyKey[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { COLLAB_REVOCATION_VERIFY_KEYS: verifyKeys, ...rest } = env;
  const parsed = Env.safeParse(rest);
  if (!parsed.success) {
    throw new Error(`Invalid collab configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const production = parsed.data.NODE_ENV === 'production';
  if (production) {
    const token = parsed.data.COLLAB_SERVICE_TOKEN;
    if (token.includes('dev-only') || token.length < 32) {
      throw new Error(
        'Invalid collab configuration: COLLAB_SERVICE_TOKEN must be set to a secret of at least 32 characters in production',
      );
    }
  }
  return { ...parsed.data, revocationVerifyKeys: parseVerifyKeys(verifyKeys, production) };
}
