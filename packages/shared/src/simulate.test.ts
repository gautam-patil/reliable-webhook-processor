import { describe, it, expect } from 'vitest';
import { parseSimulate } from './simulate';

describe('parseSimulate', () => {
  it('defaults to ok', () => {
    expect(parseSimulate(undefined)).toEqual({ kind: 'ok' });
    expect(parseSimulate(null)).toEqual({ kind: 'ok' });
    expect(parseSimulate('')).toEqual({ kind: 'ok' });
    expect(parseSimulate('ok')).toEqual({ kind: 'ok' });
  });

  it('parses the documented values', () => {
    expect(parseSimulate('always_fail')).toEqual({ kind: 'always_fail' });
    expect(parseSimulate('fail_then_succeed:2')).toEqual({ kind: 'fail_then_succeed', failures: 2 });
    expect(parseSimulate('slow:5')).toEqual({ kind: 'slow', seconds: 5 });
  });

  it('ignores case and whitespace', () => {
    expect(parseSimulate('  FAIL_THEN_SUCCEED:3 ')).toEqual({ kind: 'fail_then_succeed', failures: 3 });
    expect(parseSimulate('Slow:1')).toEqual({ kind: 'slow', seconds: 1 });
  });

  it('accepts zero and large counts', () => {
    expect(parseSimulate('slow:0')).toEqual({ kind: 'slow', seconds: 0 });
    expect(parseSimulate('fail_then_succeed:0')).toEqual({ kind: 'fail_then_succeed', failures: 0 });
    expect(parseSimulate('fail_then_succeed:999')).toEqual({ kind: 'fail_then_succeed', failures: 999 });
  });

  it('treats malformed numbers as ok with a warning', () => {
    for (const value of ['slow:-5', 'slow:1.5', 'slow:abc', 'slow:', 'slow', 'fail_then_succeed:x']) {
      const result = parseSimulate(value);
      expect(result.kind).toBe('ok');
      expect(result).toHaveProperty('warning');
    }
  });

  it('treats unknown values and non-strings as ok with a warning', () => {
    expect(parseSimulate('explode')).toMatchObject({ kind: 'ok', warning: expect.any(String) });
    expect(parseSimulate(42)).toMatchObject({ kind: 'ok', warning: expect.any(String) });
    expect(parseSimulate({ a: 1 })).toMatchObject({ kind: 'ok', warning: expect.any(String) });
  });
});
