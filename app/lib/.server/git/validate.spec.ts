import { describe, expect, it } from 'vitest';
import { baseUrlSchema, isBaseBranch } from './validate';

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

describe('baseUrlSchema', () => {
  it.each([
    ['https://git.corp', 'https://git.corp'],
    ['  https://git.corp/  ', 'https://git.corp'],
    ['https://git.corp:8443/gitlab//', 'https://git.corp:8443/gitlab'],
    ['http://git.corp:80/', 'http://git.corp'],
    ['HTTPS://Git.Corp/x', 'https://git.corp/x'],
  ])('%j → %s', (input, out) => {
    expect(baseUrlSchema.parse(input)).toBe(out);
  });

  // API paths are appended to the stored value: nothing after the path may survive, not even an empty `?` or `#`.
  it.each([
    'https://x/?',
    'https://x/#',
    'https://x?',
    'https://x#',
    'https://x/a?#',
    'https://x/?a=1',
    'https://x/#frag',
    'https://u@x',
    'https://u:p@x',
    'ftp://x',
    'git.corp',
    '',
  ])('refuses %j', (input) => {
    expect(baseUrlSchema.safeParse(input).success).toBe(false);
  });
});
