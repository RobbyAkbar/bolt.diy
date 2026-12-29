import { describe, expect, it } from 'vitest';
import { t } from './index';

describe('t()', () => {
  it('returns the English text; unknown key -> the key; placeholders filled', () => {
    expect(t('common.signOut')).toBe('Sign out');
    expect(t('nope.nope')).toBe('nope.nope');
    expect(t('admin.users.count', { n: 3 })).toBe('3 users');
  });
});
