import { z } from 'zod';

const intFromEnv = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const configSchema = z.object({
  DATABASE_URL: z.string().url(),
  MAX_ATTEMPTS: intFromEnv(5),
  BACKOFF_BASE_MS: intFromEnv(2000),
  BACKOFF_MAX_MS: intFromEnv(60000),
  LEASE_MS: intFromEnv(30000),
  POLL_INTERVAL_MS: intFromEnv(1000),
  WORKER_CONCURRENCY: intFromEnv(5),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid configuration: ${parsed.error.message}`);
  }
  const c = parsed.data;
  return {
    databaseUrl: c.DATABASE_URL,
    maxAttempts: c.MAX_ATTEMPTS,
    backoffBaseMs: c.BACKOFF_BASE_MS,
    backoffMaxMs: c.BACKOFF_MAX_MS,
    leaseMs: c.LEASE_MS,
    pollIntervalMs: c.POLL_INTERVAL_MS,
    workerConcurrency: c.WORKER_CONCURRENCY,
  };
}
