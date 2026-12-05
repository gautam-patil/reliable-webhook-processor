export type Simulation =
  | { kind: 'ok'; warning?: string }
  | { kind: 'fail_then_succeed'; failures: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number };

const INTEGER = /^\d+$/;

export function parseSimulate(raw: unknown): Simulation {
  if (raw === undefined || raw === null) return { kind: 'ok' };
  if (typeof raw !== 'string') {
    return { kind: 'ok', warning: `simulate must be a string, got ${typeof raw}` };
  }

  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'ok') return { kind: 'ok' };
  if (value === 'always_fail') return { kind: 'always_fail' };

  const [name, arg] = value.split(':', 2);
  if (name === 'fail_then_succeed' || name === 'slow') {
    if (arg === undefined || !INTEGER.test(arg)) {
      return { kind: 'ok', warning: `invalid simulate value "${raw}", treated as ok` };
    }
    const n = Number(arg);
    return name === 'slow' ? { kind: 'slow', seconds: n } : { kind: 'fail_then_succeed', failures: n };
  }

  return { kind: 'ok', warning: `unknown simulate value "${raw}", treated as ok` };
}
