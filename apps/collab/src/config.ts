import { z } from 'zod';

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  COLLAB_PORT: z.coerce.number().int().positive().default(1234),
  COLLAB_HOST: z.string().default('0.0.0.0'),
  // Restricted role: only the collab tables (see docs/DATABASE.md "Database roles").
  COLLAB_DATABASE_URL: z
    .string()
    .url()
    .default('postgres://syncspace_collab:syncspace_collab_dev@localhost:5433/syncspace'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid collab configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
