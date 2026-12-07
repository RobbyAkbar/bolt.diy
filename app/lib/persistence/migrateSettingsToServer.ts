/**
 * One-time, user-approved move of browser-held API keys and provider settings to the signed-in account.
 */

import Cookies from 'js-cookie';
import { putUserSecret, putUserSettings, type AccountSettings, type SecretInfo } from './serverSettings';
import { removeSecureCookie } from '~/lib/api/secure-cookies';
import { refreshUserSettings } from '~/lib/stores/userSettings';
import type { IProviderSetting } from '~/types/model';

export const SETTINGS_MIGRATION_KEY = 'bolt_settings_migrated_to';

export type BrowserSettings = {
  keys: Record<string, string>;
  providers: Record<string, IProviderSetting> | null;
  selection: { provider?: string; model?: string };
};

function parseJson(raw: string | null | undefined): Record<string, any> | null {
  try {
    const value = raw ? JSON.parse(raw) : null;

    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function findBrowserSettings(): BrowserSettings {
  const keys: Record<string, string> = {};

  for (const [name, value] of Object.entries(parseJson(Cookies.get('apiKeys')) ?? {})) {
    // Mirrors the server's secret limits (store.ts); anything else could never be stored and would fail the whole upload.
    if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(name) && value.trim() && value.length <= 4096) {
      keys[name] = value;
    }
  }

  const stored = parseJson(localStorage.getItem('provider_settings'));

  let providers: BrowserSettings['providers'] = null;

  if (stored) {
    providers = Object.fromEntries(Object.entries(stored).map(([name, entry]) => [name, entry?.settings ?? {}]));
  } else {
    providers = parseJson(Cookies.get('providers')) as BrowserSettings['providers'];
  }

  if (providers && Object.keys(providers).length === 0) {
    providers = null;
  }

  return {
    keys,
    providers,
    selection: { provider: Cookies.get('selectedProvider'), model: Cookies.get('selectedModel') },
  };
}

export function pendingMigration(
  userId: string,
  keysEnabled: boolean,
  serverHasSettings: boolean,
): BrowserSettings | null {
  if (localStorage.getItem(SETTINGS_MIGRATION_KEY) === userId) {
    return null;
  }

  const found = findBrowserSettings();

  if (!Object.keys(found.keys).length && !found.providers) {
    localStorage.setItem(SETTINGS_MIGRATION_KEY, userId);

    return null;
  }

  if (!keysEnabled) {
    // Keys wait until the account can store them; settings move only if the account has none (else nothing is offerable).
    found.keys = {};

    return found.providers && !serverHasSettings ? found : null;
  }

  return found;
}

export function migrationPrompt(found: BrowserSettings): string {
  const names = Object.keys(found.keys);

  if (!names.length) {
    return 'Found provider settings in this browser. Save them to your account?';
  }

  const listed = names.length > 3 ? `${names.slice(0, 3).join(', ')}, …` : names.join(', ');

  return `Found ${names.length} API keys in this browser (${listed}). Save them to your account?`;
}

export async function saveBrowserSettings(
  userId: string,
  found: BrowserSettings,
  server: { settings: AccountSettings | null; secrets: Record<string, SecretInfo> },
): Promise<{ ok: boolean; saved: number; uploadedSettings: boolean }> {
  let saved = 0;
  let ok = true;
  let uploadedSettings = false;

  try {
    for (const [name, value] of Object.entries(found.keys)) {
      if (!server.secrets[name] || server.secrets[name].unreadable) {
        await putUserSecret(name, value);
        saved++;
      }
    }

    if (server.settings === null && found.providers) {
      await putUserSettings({
        providers: found.providers,
        selectedProvider: found.selection.provider,
        selectedModel: found.selection.model,
      });
      uploadedSettings = true;
    }

    // Keys left in the cookie that we did not look at (account keys disabled) must survive.
    const waiting = Object.keys(findBrowserSettings().keys).some((name) => !(name in found.keys));

    if (!waiting) {
      removeSecureCookie('apiKeys');
      localStorage.setItem(SETTINGS_MIGRATION_KEY, userId);
    }

    removeSecureCookie('providers');
  } catch (error) {
    console.error(
      'Moving browser settings to the account failed:',
      error instanceof Error ? error.message : 'unknown error',
    );
    ok = false;
  }

  await refreshUserSettings().catch(() => undefined);

  return { ok, saved, uploadedSettings };
}

export function skipBrowserSettings(userId: string): void {
  localStorage.setItem(SETTINGS_MIGRATION_KEY, userId);
}

export function migrationResultMessage({
  saved,
  uploadedSettings,
}: {
  saved: number;
  uploadedSettings: boolean;
}): string {
  if (saved) {
    return `Saved ${saved} keys to your account.`;
  }

  return uploadedSettings ? 'Saved your settings to your account.' : 'Your account already has these settings.';
}
