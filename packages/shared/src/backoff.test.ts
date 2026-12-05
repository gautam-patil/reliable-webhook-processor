import { describe, it, expect } from 'vitest';
import { backoffMs } from './backoff';

const opts = { baseMs: 1000, maxMs: 30000 };

describe('backoffMs', () => {
  it('doubles each attempt', () => {
    expect(backoffMs(1, opts)).toBe(1000);
    expect(backoffMs(2, opts)).toBe(2000);
    expect(backoffMs(3, opts)).toBe(4000);
    expect(backoffMs(4, opts)).toBe(8000);
  });

  it('caps at maxMs', () => {
    expect(backoffMs(10, opts)).toBe(30000);
    expect(backoffMs(50, opts)).toBe(30000);
  });

  it('treats attempt 0 like attempt 1', () => {
    expect(backoffMs(0, opts)).toBe(1000);
  });

  it('adds bounded jitter', () => {
    for (let i = 0; i < 20; i++) {
      const delay = backoffMs(2, { ...opts, jitterMs: 500 });
      expect(delay).toBeGreaterThanOrEqual(2000);
      expect(delay).toBeLessThan(2500);
    }
  });
});
