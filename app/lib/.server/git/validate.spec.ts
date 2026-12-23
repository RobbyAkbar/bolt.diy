import { describe, expect, it } from 'vitest';
import { isBaseBranch } from './validate';

describe('isBaseBranch (equal to the runtime rule)', () => {
  it.each(['main', 'release/1.0', 'a_b-c.d', 'x'.repeat(100)])('accepts %s', (b) => {
    expect(isBaseBranch(b)).toBe(true);
  });

  it.each(['', '-x', '/x', 'a..b', 'a//b', 'a/', 'a.lock', 'a b', 'a~b', 'x'.repeat(101), 'é', 42, null])(
    'rejects %j',
    (b) => {
      expect(isBaseBranch(b)).toBe(false);
    },
  );
});
