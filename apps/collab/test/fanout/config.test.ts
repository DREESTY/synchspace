import { inspect } from 'node:util';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { DEV_SERVICE_TOKEN } from '../../src/config.js';
import { loadFanoutConfig } from '../../src/fanout/config.js';
import { MessageType, channelFor, openEnvelope, sealEnvelope } from '../../src/fanout/envelope.js';
import { DEV_FANOUT_SECRET, Keyring } from '../../src/fanout/keys.js';
import { LIMITS, ROOM, secret } from './support.js';

const BASE = {
  NODE_ENV: 'production' as 'development' | 'test' | 'production',
  REDIS_URL: 'redis://redis:6379',
  COLLAB_SERVICE_TOKEN: 'a-real-production-service-token-0123456789',
  COLLAB_MAX_UPDATE_BYTES: 1_048_576,
  COLLAB_MAX_DOCUMENT_BYTES: 5_242_880,
};

const b64 = (b: Buffer) => b.toString('base64');

function load(env: Record<string, string>, base: Partial<typeof BASE> = {}) {
  return loadFanoutConfig(env, { ...BASE, ...base });
}

/** Every form a secret could leak in. */
function forms(text: string): string[] {
  const out = [text];
  for (const enc of ['base64', 'base64url'] as const) {
    const bytes = Buffer.from(text, enc);
    out.push(bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url'));
  }
  return out.filter((f) => f.length >= 16);
}

describe('fan-out configuration (M2b)', () => {
  it('is off by default and then needs nothing', () => {
    expect(load({})).toEqual({ enabled: false });
    expect(load({ COLLAB_FANOUT: 'off', COLLAB_FANOUT_SECRET: 'garbage' })).toEqual({
      enabled: false,
    });
  });

  it('on: builds the keyring and the defaults', () => {
    const active = secret();
    const accepted = [secret(), secret()];
    const c = load({
      COLLAB_FANOUT: 'on',
      COLLAB_FANOUT_SECRET: b64(active),
      COLLAB_FANOUT_SECRETS_ACCEPTED: ` ${b64(accepted[0]!)} , ${accepted[1]!.toString('base64url')},`,
      COLLAB_INSTANCE_NAME: 'collab-1',
    });
    if (!c.enabled) throw new Error('expected enabled');
    expect(c.keyring.ids).toEqual(Keyring.of(active, accepted).ids);
    expect(c).toMatchObject({
      redisUrl: 'redis://redis:6379',
      maxSkewMs: 30_000,
      initialSyncMs: 1_000,
      remoteStoreDelayMs: 2_000,
      antiEntropyMs: 60_000,
      watchdogMs: 3_000,
      instanceName: 'collab-1',
      limits: { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5_242_880 },
    });
    const own = load({
      COLLAB_FANOUT: 'on',
      COLLAB_FANOUT_SECRET: b64(active),
      COLLAB_FANOUT_REDIS_URL: 'redis://fanout:6380',
      COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
    });
    expect(own).toMatchObject({ redisUrl: 'redis://fanout:6380', remoteStoreDelayMs: 0 });
  });

  it('the remote store delay (D4, provisional) is adjustable within 0–30 000 ms', () => {
    const s = b64(secret());
    for (const v of ['0', '2000', '10000', '30000']) {
      expect(
        load({
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: s,
          COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: v,
        }),
      ).toMatchObject({
        remoteStoreDelayMs: Number(v),
      });
    }
    for (const v of ['-1', '30001', '1.5', 'soon']) {
      expect(() =>
        load({
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: s,
          COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: v,
        }),
      ).toThrow(/COLLAB_FANOUT_REMOTE_STORE_DELAY_MS/);
    }
  });

  describe('startup validation matrix (fail fast, §3.3)', () => {
    const good = b64(secret());
    const cases: Array<[string, Record<string, string>, Partial<typeof BASE>, RegExp]> = [
      [
        'missing secret in production',
        { COLLAB_FANOUT: 'on' },
        {},
        /COLLAB_FANOUT_SECRET must be set/,
      ],
      [
        'blank secret in production',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: '  ' },
        {},
        /must be set/,
      ],
      [
        'not base64',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: 'p@ssw0rd!p@ssw0rd!p@ssw0rd!p@ssw0rd!' },
        {},
        /base64/,
      ],
      [
        'too short',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: b64(Buffer.from('0123456789abcdef0123456789abcde')),
        },
        {},
        /at least 32/,
      ],
      [
        'one repeated byte',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: b64(Buffer.alloc(48, 0x61)) },
        {},
        /repeated byte/,
      ],
      [
        'development secret in production',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: DEV_FANOUT_SECRET },
        {},
        /development secret/,
      ],
      [
        'development secret as an accepted key in production',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: good,
          COLLAB_FANOUT_SECRETS_ACCEPTED: DEV_FANOUT_SECRET,
        },
        {},
        /COLLAB_FANOUT_SECRETS_ACCEPTED must not be the development secret/,
      ],
      [
        'same text as the service token',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: 'c2VydmljZS10b2tlbi1zZXJ2aWNlLXRva2VuLXNlcnZpY2UtdG9rZW4',
        },
        { COLLAB_SERVICE_TOKEN: 'c2VydmljZS10b2tlbi1zZXJ2aWNlLXRva2VuLXNlcnZpY2UtdG9rZW4' },
        /COLLAB_SERVICE_TOKEN/,
      ],
      [
        'decodes to the service token bytes',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: b64(Buffer.from(BASE.COLLAB_SERVICE_TOKEN)) },
        {},
        /COLLAB_SERVICE_TOKEN/,
      ],
      [
        'same bytes as the service token, other encoding',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: Buffer.from(
            'c2VydmljZS10b2tlbi1zZXJ2aWNlLXRva2VuLXNlcnZpY2UtdG9rZW4',
            'base64url',
          ).toString('base64'),
        },
        { COLLAB_SERVICE_TOKEN: 'c2VydmljZS10b2tlbi1zZXJ2aWNlLXRva2VuLXNlcnZpY2UtdG9rZW4' },
        /COLLAB_SERVICE_TOKEN/,
      ],
      [
        'three accepted keys',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: good,
          COLLAB_FANOUT_SECRETS_ACCEPTED: [secret(), secret(), secret()].map(b64).join(','),
        },
        {},
        /at most 2/,
      ],
      [
        'accepted repeats the active key',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: good, COLLAB_FANOUT_SECRETS_ACCEPTED: good },
        {},
        /must not repeat/,
      ],
      [
        'invalid accepted key',
        {
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: good,
          COLLAB_FANOUT_SECRETS_ACCEPTED: 'short',
        },
        {},
        /COLLAB_FANOUT_SECRETS_ACCEPTED/,
      ],
      ['unknown switch value', { COLLAB_FANOUT: 'yes' }, {}, /COLLAB_FANOUT/],
      [
        'skew out of range',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: good, COLLAB_FANOUT_MAX_SKEW_MS: '999' },
        {},
        /COLLAB_FANOUT_MAX_SKEW_MS/,
      ],
      [
        'bad instance name',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: good, COLLAB_INSTANCE_NAME: 'a b' },
        {},
        /COLLAB_INSTANCE_NAME/,
      ],
      [
        'bad redis url',
        { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: good, COLLAB_FANOUT_REDIS_URL: 'not a url' },
        {},
        /COLLAB_FANOUT_REDIS_URL/,
      ],
    ];
    it.each(cases)('refuses: %s', (_, env, base, expected) => {
      expect(() => load(env, base)).toThrow(expected);
    });

    it('outside production the development secret is the default, and is accepted', () => {
      for (const NODE_ENV of ['development', 'test'] as const) {
        const c = load(
          { COLLAB_FANOUT: 'on' },
          { NODE_ENV, COLLAB_SERVICE_TOKEN: DEV_SERVICE_TOKEN },
        );
        expect(c.enabled).toBe(true);
        const explicit = load(
          { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: DEV_FANOUT_SECRET },
          { NODE_ENV, COLLAB_SERVICE_TOKEN: DEV_SERVICE_TOKEN },
        );
        expect(explicit.enabled && explicit.keyring.ids).toEqual(c.enabled && c.keyring.ids);
      }
    });

    it('a message signed with the development key is not accepted by a production keyring', () => {
      const dev = load(
        { COLLAB_FANOUT: 'on' },
        { NODE_ENV: 'development', COLLAB_SERVICE_TOKEN: DEV_SERVICE_TOKEN },
      );
      const prod = load({ COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: b64(secret()) });
      if (!dev.enabled || !prod.enabled) throw new Error('expected enabled');
      const sealed = sealEnvelope(
        {
          type: MessageType.UPDATE,
          senderId: Buffer.alloc(16, 1),
          seq: 1,
          sentAt: Date.now(),
          room: ROOM,
          payload: Buffer.of(1),
        },
        dev.keyring.active,
        channelFor(ROOM),
        LIMITS,
      );
      expect(openEnvelope(sealed, channelFor(ROOM), prod.keyring, LIMITS)).toEqual({
        ok: false,
        reason: 'unknown-key',
      });
    });
  });

  describe('secrets never appear in errors, printed config or logs (§3.6)', () => {
    it('no refusal message contains the offending value in any encoding', () => {
      const values = [
        Buffer.alloc(24, 3).toString('base64'), // too short
        b64(Buffer.alloc(40, 0x55)), // repeated
        'not-base64-but-secret-looking-value!!',
        DEV_FANOUT_SECRET,
      ];
      for (const v of values) {
        for (const env of [
          { COLLAB_FANOUT: 'on', COLLAB_FANOUT_SECRET: v },
          {
            COLLAB_FANOUT: 'on',
            COLLAB_FANOUT_SECRET: b64(secret()),
            COLLAB_FANOUT_SECRETS_ACCEPTED: v,
          },
        ]) {
          let message = '';
          try {
            load(env);
          } catch (e) {
            message = `${(e as Error).message}\n${(e as Error).stack ?? ''}\n${inspect(e)}`;
          }
          expect(message, `value ${v.slice(0, 4)}…`).not.toBe('');
          for (const f of forms(v)) expect(message).not.toContain(f);
        }
      }
    });

    it('zod errors for other variables do not carry secret values', () => {
      const s = b64(secret());
      let message = '';
      try {
        load({
          COLLAB_FANOUT: 'on',
          COLLAB_FANOUT_SECRET: s,
          COLLAB_FANOUT_SECRETS_ACCEPTED: s,
          COLLAB_FANOUT_MAX_SKEW_MS: 'x',
          COLLAB_FANOUT_REDIS_URL: 'redis//user:hunter2-password@host',
        });
      } catch (e) {
        message = `${(e as Error).message}\n${inspect(e)}`;
      }
      expect(message).toMatch(/COLLAB_FANOUT_MAX_SKEW_MS/);
      for (const f of forms(s)) expect(message).not.toContain(f);
      expect(message).not.toContain('hunter2-password');
    });

    it('the loaded configuration, printed or logged, shows key ids only', () => {
      const active = secret();
      const accepted = secret();
      const c = load({
        COLLAB_FANOUT: 'on',
        COLLAB_FANOUT_SECRET: b64(active),
        COLLAB_FANOUT_SECRETS_ACCEPTED: b64(accepted),
      });
      if (!c.enabled) throw new Error('expected enabled');
      const lines: string[] = [];
      const logger = pino({ level: 'trace' }, { write: (l: string) => void lines.push(l) });
      logger.info({ fanout: c }, 'fan-out configured');
      logger.info({ keyring: c.keyring, key: c.keyring.active }, 'keys');
      logger.info(c, 'flat');
      const outputs = [...lines, inspect(c, { depth: 10 }), JSON.stringify(c), String(c.keyring)];
      const material = [active, accepted, c.keyring.active.macKey.export()].flatMap((m) => [
        m.toString('hex'),
        m.toString('base64'),
        m.toString('base64url'),
      ]);
      for (const out of outputs) {
        for (const m of material) expect(out).not.toContain(m);
      }
      expect(lines.join('')).toContain(c.keyring.active.idHex);
    });
  });
});
