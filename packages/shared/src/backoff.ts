export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  jitterMs?: number;
}

export function backoffMs(attempt: number, opts: BackoffOptions): number {
  const exponent = Math.max(0, attempt - 1);
  const delay = Math.min(opts.baseMs * 2 ** exponent, opts.maxMs);
  const jitter = opts.jitterMs ? Math.floor(Math.random() * opts.jitterMs) : 0;
  return delay + jitter;
}
