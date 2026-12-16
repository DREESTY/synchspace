import { z } from 'zod';
import type { Config } from '../config.js';
import type { Limits } from './envelope.js';
import { DEV_FANOUT_SECRET, decodeSecret, FanoutConfigError, Keyring } from './keys.js';

/**
 * Fan-out configuration (Phase 5 M2b; docs/PHASE_5_FANOUT_SPEC_DRAFT.md §3.1–3.3).
 *
 * Kept apart from the main `loadConfig` on purpose: nothing in the running server reads it until
 * M2c wires fan-out in. It validates fail-fast, and its errors name the variable and the rule,
 * never a value. The result holds no secret text: only the keyring, whose key material stays in
 * KeyObjects and whose printed form is its key ids.
 *
 * | variable                              | default                                   |
 * |---------------------------------------|-------------------------------------------|
 * | COLLAB_FANOUT                         | `off` (`on` enables)                      |
 * | COLLAB_FANOUT_SECRET                  | required when on; dev secret outside prod |
 * | COLLAB_FANOUT_SECRETS_ACCEPTED        | none (comma-separated, at most 2)         |
 * | COLLAB_FANOUT_REDIS_URL               | REDIS_URL                                 |
 * | COLLAB_FANOUT_MAX_SKEW_MS             | 30 000 (1 000–300 000)                    |
 * | COLLAB_FANOUT_INITIAL_SYNC_MS         | 1 000 (0–10 000)                          |
 * | COLLAB_FANOUT_REMOTE_STORE_DELAY_MS   | 2 000 (0–30 000; provisional, D4)         |
 * | COLLAB_FANOUT_ANTI_ENTROPY_MS         | 60 000 (5 000–3 600 000)                  |
 * | COLLAB_FANOUT_WATCHDOG_MS             | 3 000 (1 000–60 000); M4                  |
 * | COLLAB_INSTANCE_NAME                  | none (a label for logs; never trusted)    |
 */

const ranged = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const Env = z.object({
  COLLAB_FANOUT: z.enum(['on', 'off']).default('off'),
  COLLAB_FANOUT_SECRET: z.string().optional(),
  COLLAB_FANOUT_SECRETS_ACCEPTED: z.string().optional(),
  COLLAB_FANOUT_REDIS_URL: z.string().url().optional(),
  COLLAB_FANOUT_MAX_SKEW_MS: ranged(30_000, 1_000, 300_000),
  COLLAB_FANOUT_INITIAL_SYNC_MS: ranged(1_000, 0, 10_000),
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: ranged(2_000, 0, 30_000),
  COLLAB_FANOUT_ANTI_ENTROPY_MS: ranged(60_000, 5_000, 3_600_000),
  COLLAB_FANOUT_WATCHDOG_MS: ranged(3_000, 1_000, 60_000),
  COLLAB_INSTANCE_NAME: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .optional(),
});

/** The secret variables: zod never sees or reports their values. */
const SECRET_VARIABLES = ['COLLAB_FANOUT_SECRET', 'COLLAB_FANOUT_SECRETS_ACCEPTED'] as const;

export type FanoutConfig =
  | { enabled: false }
  | {
      enabled: true;
      keyring: Keyring;
      redisUrl: string;
      maxSkewMs: number;
      initialSyncMs: number;
      remoteStoreDelayMs: number;
      antiEntropyMs: number;
      watchdogMs: number;
      instanceName: string | undefined;
      limits: Limits;
    };

type Base = Pick<
  Config,
  | 'NODE_ENV'
  | 'REDIS_URL'
  | 'COLLAB_SERVICE_TOKEN'
  | 'COLLAB_MAX_UPDATE_BYTES'
  | 'COLLAB_MAX_DOCUMENT_BYTES'
>;

/**
 * Reads and validates the fan-out settings. Throws {@link FanoutConfigError} (or an error naming
 * the non-secret variables zod refused) when fan-out is on and anything is wrong.
 */
export function loadFanoutConfig(env: NodeJS.ProcessEnv, base: Base): FanoutConfig {
  // Secret values are taken out before zod parses anything, so no zod message can contain them.
  const plain: Record<string, string | undefined> = { ...env };
  for (const name of SECRET_VARIABLES) delete plain[name];
  const parsed = Env.safeParse(plain);
  if (!parsed.success) {
    throw new Error(`Invalid collab configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  if (c.COLLAB_FANOUT === 'off') return { enabled: false };

  const production = base.NODE_ENV === 'production';
  const activeText =
    nonEmpty(env.COLLAB_FANOUT_SECRET) ?? (production ? undefined : DEV_FANOUT_SECRET);
  if (activeText === undefined) {
    throw new FanoutConfigError(
      'COLLAB_FANOUT_SECRET',
      'must be set when COLLAB_FANOUT=on in production',
    );
  }
  const acceptedTexts = (nonEmpty(env.COLLAB_FANOUT_SECRETS_ACCEPTED) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const active = decodeSecret('COLLAB_FANOUT_SECRET', activeText);
  const accepted = acceptedTexts.map((t) => decodeSecret('COLLAB_FANOUT_SECRETS_ACCEPTED', t));
  const dev = Buffer.from(DEV_FANOUT_SECRET, 'base64');
  const service = base.COLLAB_SERVICE_TOKEN;
  for (const [name, bytes, text] of [
    ['COLLAB_FANOUT_SECRET', active, activeText] as const,
    ...accepted.map((b, i) => ['COLLAB_FANOUT_SECRETS_ACCEPTED', b, acceptedTexts[i]!] as const),
  ]) {
    if (production && bytes.equals(dev)) {
      throw new FanoutConfigError(name, 'must not be the development secret in production');
    }
    if (
      text === service ||
      bytes.equals(Buffer.from(service, 'utf8')) ||
      decodesTo(service, bytes)
    ) {
      throw new FanoutConfigError(name, 'must not be the same as COLLAB_SERVICE_TOKEN');
    }
  }

  return {
    enabled: true,
    keyring: Keyring.of(active, accepted),
    redisUrl: c.COLLAB_FANOUT_REDIS_URL ?? base.REDIS_URL,
    maxSkewMs: c.COLLAB_FANOUT_MAX_SKEW_MS,
    initialSyncMs: c.COLLAB_FANOUT_INITIAL_SYNC_MS,
    remoteStoreDelayMs: c.COLLAB_FANOUT_REMOTE_STORE_DELAY_MS,
    antiEntropyMs: c.COLLAB_FANOUT_ANTI_ENTROPY_MS,
    watchdogMs: c.COLLAB_FANOUT_WATCHDOG_MS,
    instanceName: c.COLLAB_INSTANCE_NAME,
    limits: {
      maxUpdateBytes: base.COLLAB_MAX_UPDATE_BYTES,
      maxDocumentBytes: base.COLLAB_MAX_DOCUMENT_BYTES,
    },
  };
}

function nonEmpty(v: string | undefined): string | undefined {
  return v !== undefined && v.trim().length > 0 ? v : undefined;
}

/** Whether `text`, read as base64 or base64url, is exactly `bytes`. */
function decodesTo(text: string, bytes: Buffer): boolean {
  try {
    return decodeSecret('COLLAB_SERVICE_TOKEN', text).equals(bytes);
  } catch {
    return false;
  }
}
