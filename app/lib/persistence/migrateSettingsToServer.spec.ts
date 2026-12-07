import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  putUserSecret: vi.fn(async () => undefined),
  putUserSettings: vi.fn(async () => undefined),
  refreshUserSettings: vi.fn(async () => undefined),
  removeSecureCookie: vi.fn(),
}));

vi.mock('~/lib/persistence/serverSettings', () => ({
  putUserSecret: api.putUserSecret,
  putUserSettings: api.putUserSettings,
}));
vi.mock('~/lib/stores/userSettings', () => ({ refreshUserSettings: api.refreshUserSettings }));
vi.mock('~/lib/api/secure-cookies', () => ({ removeSecureCookie: api.removeSecureCookie }));

import {
  SETTINGS_MIGRATION_KEY,
  findBrowserSettings,
  migrationPrompt,
  migrationResultMessage,
  pendingMigration,
  saveBrowserSettings,
  skipBrowserSettings,
  type BrowserSettings,
} from './migrateSettingsToServer';

const setCookie = (name: string, value: unknown) => {
  document.cookie = `${name}=${encodeURIComponent(JSON.stringify(value))}; path=/`;
};

const clearBrowser = () => {
  document.cookie.split('; ').forEach((c) => (document.cookie = `${c.split('=')[0]}=; path=/; max-age=0`));
  localStorage.clear();
};

const keys = { OpenAI: 'sk-1', Anthropic: 'sk-2' };
const providers = { OpenAI: { enabled: true, baseUrl: 'http://x' } };

const found = (over: Partial<BrowserSettings> = {}): BrowserSettings => ({
  keys,
  providers,
  selection: { provider: 'OpenAI', model: 'm' },
  ...over,
});

const noServer = { settings: null, secrets: {} };

describe('migrateSettingsToServer', () => {
  beforeEach(() => {
    clearBrowser();
    vi.clearAllMocks();
  });

  it('marker is per user', () => {
    setCookie('apiKeys', keys);
    localStorage.setItem(SETTINGS_MIGRATION_KEY, 'u1');

    expect(pendingMigration('u1', true, false)).toBeNull();
    expect(pendingMigration('u2', true, false)).not.toBeNull();
  });

  it('nothing to move sets the marker without a prompt', () => {
    expect(pendingMigration('u1', true, false)).toBeNull();
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBe('u1');
  });

  it('reads keys, localStorage providers and selection', () => {
    setCookie('apiKeys', { ...keys, Empty: '' });
    localStorage.setItem('provider_settings', JSON.stringify({ OpenAI: { settings: providers.OpenAI } }));
    document.cookie = 'selectedProvider=OpenAI; path=/';
    document.cookie = 'selectedModel=m; path=/';

    expect(pendingMigration('u1', true, false)).toEqual(found());
  });

  it('falls back to the providers cookie', () => {
    setCookie('providers', providers);

    expect(pendingMigration('u1', true, false)?.providers).toEqual(providers);
  });

  it('prompt lists names, never values', () => {
    const text = migrationPrompt(found());

    expect(text).toBe('Found 2 API keys in this browser (OpenAI, Anthropic). Save them to your account?');
    expect(text).not.toContain('sk-');
    expect(migrationPrompt(found({ keys: { A: '1', B: '2', C: '3', D: '4' } }))).toContain('(A, B, C, …)');
    expect(migrationPrompt(found({ keys: {} }))).toBe(
      'Found provider settings in this browser. Save them to your account?',
    );
  });

  it('server key wins', async () => {
    const result = await saveBrowserSettings('u1', found(), {
      settings: null,
      secrets: { OpenAI: { last4: '1234', unreadable: false, updatedAt: '' } },
    });

    expect(api.putUserSecret.mock.calls).toEqual([['Anthropic', 'sk-2']]);
    expect(result).toEqual({ ok: true, saved: 1, uploadedSettings: true });
  });

  it('an unreadable server row is replaced by the browser key', async () => {
    const res = await saveBrowserSettings('u1', found({ providers: null }), {
      settings: null,
      secrets: {
        OpenAI: { last4: null, unreadable: true, updatedAt: 't' },
        Anthropic: { last4: null, unreadable: false, updatedAt: 't' },
      },
    });

    expect(api.putUserSecret).toHaveBeenCalledTimes(1);
    expect(api.putUserSecret).toHaveBeenCalledWith('OpenAI', 'sk-1');
    expect(res.saved).toBe(1);
  });

  it('keys the server would reject are ignored', () => {
    setCookie('apiKeys', { 'bad name': 'sk-1', Blank: '   ', Huge: 'x'.repeat(4097), OpenAI: 'sk-ok' });

    expect(findBrowserSettings().keys).toEqual({ OpenAI: 'sk-ok' });
  });

  it('settings uploaded only when the server has none', async () => {
    await saveBrowserSettings('u1', found(), noServer);
    expect(api.putUserSettings).toHaveBeenCalledWith({
      providers,
      selectedProvider: 'OpenAI',
      selectedModel: 'm',
    });

    api.putUserSettings.mockClear();
    await saveBrowserSettings('u1', found(), { settings: { providers: {} }, secrets: {} });
    expect(api.putUserSettings).not.toHaveBeenCalled();
  });

  it('full success removes both cookies and sets the marker', async () => {
    await saveBrowserSettings('u1', found(), noServer);

    expect(api.removeSecureCookie.mock.calls.map(([n]) => n).sort()).toEqual(['apiKeys', 'providers']);
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBe('u1');
    expect(api.refreshUserSettings).toHaveBeenCalled();
  });

  it('partial failure keeps cookies and no marker', async () => {
    api.putUserSecret.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));

    const result = await saveBrowserSettings('u1', found(), noServer);

    expect(result.ok).toBe(false);
    expect(api.removeSecureCookie).not.toHaveBeenCalled();
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBeNull();
    expect(api.refreshUserSettings).toHaveBeenCalled();
  });

  it('skip sets the marker and leaves the cookies', () => {
    setCookie('apiKeys', keys);
    skipBrowserSettings('u1');

    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBe('u1');
    expect(api.removeSecureCookie).not.toHaveBeenCalled();
    expect(document.cookie).toContain('apiKeys');
  });

  it('keysEnabled false offers settings only', () => {
    setCookie('apiKeys', keys);
    setCookie('providers', providers);

    expect(pendingMigration('u1', false, false)?.keys).toEqual({});
    expect(pendingMigration('u1', false, false)?.providers).toEqual(providers);

    clearBrowser();
    setCookie('apiKeys', keys);
    expect(pendingMigration('u1', false, false)).toBeNull();
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBeNull();
  });

  it('keys disabled and server has settings offers nothing and sets no marker', () => {
    setCookie('providers', providers);

    expect(pendingMigration('u1', false, true)).toBeNull();
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBeNull();
  });

  it('keys disabled: settings-only save is not offered again next load', async () => {
    setCookie('apiKeys', keys);
    localStorage.setItem('provider_settings', JSON.stringify({ OpenAI: { settings: providers.OpenAI } }));

    const first = pendingMigration('u1', false, false)!;
    const result = await saveBrowserSettings('u1', first, noServer);

    expect(result).toEqual({ ok: true, saved: 0, uploadedSettings: true });

    // Waiting keys survive: apiKeys cookie kept, marker unset.
    expect(api.removeSecureCookie.mock.calls.map(([n]) => n)).toEqual(['providers']);
    expect(localStorage.getItem(SETTINGS_MIGRATION_KEY)).toBeNull();
    expect(pendingMigration('u1', false, true)).toBeNull();
  });

  it('reports nothing uploaded when the account already has settings and keys', async () => {
    const result = await saveBrowserSettings('u1', found({ keys: {} }), {
      settings: { providers: {} },
      secrets: {},
    });

    expect(result).toEqual({ ok: true, saved: 0, uploadedSettings: false });
  });

  it('result message reflects what was uploaded', () => {
    expect(migrationResultMessage({ saved: 2, uploadedSettings: true })).toBe('Saved 2 keys to your account.');
    expect(migrationResultMessage({ saved: 0, uploadedSettings: true })).toBe('Saved your settings to your account.');
    expect(migrationResultMessage({ saved: 0, uploadedSettings: false })).toBe(
      'Your account already has these settings.',
    );
  });
});
