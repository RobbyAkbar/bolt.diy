/**
 * Account-level provider settings for signed-in users on an auth-configured deployment ("server mode").
 * Cycle note: settings.ts imports this module and this module imports settings.ts; every cross-use is inside a
 * function, never at module evaluation.
 */

import { atom, map } from 'nanostores';
import { toast } from 'react-toastify';
import { providersStore, updateProviderSettings } from './settings';
import { isServerHistory, openDatabase } from '~/lib/persistence/db';
import {
  deleteUserSecret,
  fetchUserSettings,
  putUserSecret,
  putUserSettings,
  type AccountSettings,
  type SecretInfo,
  type UserSettingsResponse,
} from '~/lib/persistence/serverSettings';
import type { IProviderSetting } from '~/types/model';

export const userSettingsMode = atom<'pending' | 'local' | 'server'>('pending');
export const keysEnabled = atom(false);
export const secretsStore = map<Record<string, SecretInfo>>({});
export const accountSelection = atom<{ provider?: string; model?: string }>({});

export const serverKeysActive = () => userSettingsMode.get() === 'server' && keysEnabled.get();

const SAVE_DELAY_MS = 800;

let pendingChanges: Array<{ provider: string; settings: IProviderSetting }> = [];

// After a failed load the store is not the account's data, so nothing may be written back this page session.
let loadFailed = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let initPromise: Promise<{ userId: string; settings: AccountSettings | null } | null> | undefined;

/** Remembers a provider change made before the mode is known; initUserSettings replays it. */
export const recordPendingChange = (provider: string, settings: IProviderSetting) => {
  pendingChanges.push({ provider, settings });
};

function applyFetched(result: UserSettingsResponse, applyProviders: boolean) {
  keysEnabled.set(result.keysEnabled);
  secretsStore.set(result.secrets);

  if (!applyProviders) {
    return;
  }

  // A new account has no stored settings: everything starts disabled, not from this browser's localStorage.
  const settings = result.settings ?? { providers: {} };

  const all = providersStore.get();

  const next = Object.fromEntries(
    Object.entries(all).map(([name, config]) => [
      name,
      { ...config, settings: settings.providers[name] ?? ({ enabled: false } as IProviderSetting) },
    ]),
  );
  providersStore.set(next);
  accountSelection.set({ provider: settings.selectedProvider, model: settings.selectedModel });
}

export function scheduleSettingsSave() {
  if (loadFailed) {
    return;
  }

  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    saveTimer = undefined;

    const providers = Object.fromEntries(
      Object.entries(providersStore.get()).map(([name, config]) => [name, config.settings]),
    );

    const { provider, model } = accountSelection.get();

    try {
      await putUserSettings({ providers, selectedProvider: provider, selectedModel: model });
    } catch {
      toast.error('Could not save settings to your account.');
    }
  }, SAVE_DELAY_MS);
}

export function saveSelection(provider: string, model: string) {
  if (userSettingsMode.get() !== 'server') {
    return;
  }

  accountSelection.set({ provider, model });
  scheduleSettingsSave();
}

export function initUserSettings() {
  initPromise ??= load();
  return initPromise;
}

async function load() {
  const db = await openDatabase().catch(() => undefined);

  if (!db || !isServerHistory(db)) {
    userSettingsMode.set('local');
    replayPending();

    return null;
  }

  let settings: AccountSettings | null = null;

  try {
    const result = await fetchUserSettings();
    applyFetched(result, true);
    settings = result.settings;
  } catch {
    loadFailed = true;
    toast.error('Could not load settings from your account.');
  }

  userSettingsMode.set('server');
  replayPending();

  return { userId: db.userId, settings };
}

function replayPending() {
  const changes = pendingChanges;
  pendingChanges = [];
  changes.forEach(({ provider, settings }) => updateProviderSettings(provider, settings));
}

export async function refreshUserSettings() {
  // A save still waiting on its debounce holds newer provider values than the server has.
  applyFetched(await fetchUserSettings(), saveTimer === undefined);
}

export async function saveSecret(name: string, value: string) {
  await putUserSecret(name, value);
  await refreshUserSettings();
}

export async function removeSecret(name: string) {
  await deleteUserSecret(name);
  await refreshUserSettings();
}

/*
 * Every page needs the mode (pending provider changes replay from it), not only the ones that mount the sync dialog.
 * Deferred so it never runs while the settings.ts <-> userSettings.ts cycle is half-initialised.
 */
if (typeof window !== 'undefined') {
  setTimeout(() => void initUserSettings(), 0);
}
