import { beforeEach, describe, expect, it } from 'vitest';
import { en } from './en';
import { id } from './id';
import { getLang, setLang, t } from './index';

beforeEach(() => {
  localStorage.clear();
  setLang('id');
});

describe('t()', () => {
  it('defaults to id; unknown key -> the key; placeholders filled; setLang en switches', () => {
    expect(t('common.signOut')).toBe('Keluar');
    expect(t('nope.nope')).toBe('nope.nope');
    expect(t('admin.users.count', { n: 3 })).toBe('3 pengguna');
    setLang('en');
    expect(t('common.signOut')).toBe('Sign out');
  });

  it('persists the language in localStorage under rakit_lang', () => {
    setLang('en');
    expect(localStorage.getItem('rakit_lang')).toBe('en');
    expect(getLang()).toBe('en');
  });

  it('ignores an invalid stored language', () => {
    localStorage.setItem('rakit_lang', 'xx');
    expect(getLang()).toBe('id');
  });

  it('every key in id.ts is in en.ts and vice versa', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(id).sort());
  });
});
