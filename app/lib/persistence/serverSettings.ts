/**
 * Browser side of account settings (/api/user-settings, /api/user-secrets). Key values only ever travel up.
 */

import type { IProviderSetting } from '~/types/model';

export interface AccountSettings {
  providers: Record<string, IProviderSetting>;
  selectedProvider?: string;
  selectedModel?: string;
}

export interface SecretInfo {
  last4: string | null;
  unreadable: boolean;
  updatedAt: string;
}

export interface UserSettingsResponse {
  settings: AccountSettings | null;
  keysEnabled: boolean;
  secrets: Record<string, SecretInfo>;
}

const secretPath = (name: string) => `/api/user-secrets/${encodeURIComponent(name)}`;

async function send(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);

  if (!response.ok) {
    throw new Error(`${init?.method ?? 'GET'} ${url} failed: ${response.status}`);
  }

  return response;
}

const jsonPut = (body: unknown): RequestInit => ({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export async function fetchUserSettings(): Promise<UserSettingsResponse> {
  return (await send('/api/user-settings')).json();
}

export async function putUserSettings(settings: AccountSettings): Promise<void> {
  await send('/api/user-settings', jsonPut(settings));
}

export async function putUserSecret(name: string, value: string): Promise<void> {
  await send(secretPath(name), jsonPut({ value }));
}

export async function deleteUserSecret(name: string): Promise<void> {
  await send(secretPath(name), { method: 'DELETE' });
}
