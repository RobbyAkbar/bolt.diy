import { en } from './en';
import { id } from './id';

export type Lang = 'id' | 'en';

const DICTIONARIES: Record<Lang, Record<string, string>> = { id, en };
const STORAGE_KEY = 'rakit_lang';

export function getLang(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);

    return stored === 'en' || stored === 'id' ? stored : 'id';
  } catch {
    return 'id';
  }
}

export function setLang(lang: Lang): void {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // storage unavailable: the choice is not persisted
  }
}

/** Unknown key -> the key itself; `{name}` placeholders are filled from `vars`. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const text = DICTIONARIES[getLang()][key] ?? key;

  return vars ? text.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m)) : text;
}
