import { useStore } from '@nanostores/react';
import Cookies from 'js-cookie';
import React, { useState, useEffect, useCallback } from 'react';
import { toast } from 'react-toastify';
import { IconButton } from '~/components/ui/IconButton';
import { API_KEYS_UPDATED_EVENT, type ApiKeysUpdatedDetail } from '~/lib/api/apiKeys';
import { setSecureCookie } from '~/lib/api/secure-cookies';
import {
  initUserSettings,
  keysEnabled,
  removeSecret,
  saveSecret,
  secretsStore,
  serverKeysActive,
  userSettingsMode,
} from '~/lib/stores/userSettings';
import type { ProviderInfo } from '~/types/model';

interface APIKeyManagerProps {
  provider: ProviderInfo;
  apiKey: string;
  setApiKey: (key: string) => void;
  getApiKeyLink?: string;
  labelForGetApiKey?: string;
}

// cache which stores whether the provider's API key is set via environment variable
const providerEnvKeyStatusCache: Record<string, boolean> = {};

const apiKeyMemoizeCache: { [k: string]: Record<string, string> } = {};

export function getApiKeysFromCookies() {
  const storedApiKeys = Cookies.get('apiKeys');

  let parsedKeys: Record<string, string> = {};

  if (storedApiKeys) {
    parsedKeys = apiKeyMemoizeCache[storedApiKeys];

    if (!parsedKeys) {
      parsedKeys = apiKeyMemoizeCache[storedApiKeys] = JSON.parse(storedApiKeys);
    }
  }

  return parsedKeys;
}

/** Writes the key cookie unless keys live on the account; waits for the mode so a pending page never leaks one. */
export async function writeKeysCookie(keys: Record<string, string>, options?: { expires?: number }) {
  await initUserSettings();

  if (!serverKeysActive()) {
    setSecureCookie('apiKeys', JSON.stringify(keys), options);
  }
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export const APIKeyManager: React.FC<APIKeyManagerProps> = ({ provider, apiKey, setApiKey }) => {
  const [isEditing, setIsEditing] = useState(false);
  const [tempKey, setTempKey] = useState(apiKey);
  const [isEnvKeySet, setIsEnvKeySet] = useState(false);
  const mode = useStore(userSettingsMode);
  const keysOn = useStore(keysEnabled);
  const serverActive = mode === 'server' && keysOn;
  const secret = useStore(secretsStore)[provider.name];

  // Reset states and load saved key when provider changes
  useEffect(() => {
    // On the account the browser never holds key values; otherwise load the saved key from cookies
    const savedKey = serverActive ? '' : getApiKeysFromCookies()[provider.name] || '';

    setTempKey(savedKey);
    setApiKey(savedKey);
    setIsEditing(false);
  }, [provider.name, serverActive]);

  const checkEnvApiKey = useCallback(async () => {
    // Check cache first
    if (providerEnvKeyStatusCache[provider.name] !== undefined) {
      setIsEnvKeySet(providerEnvKeyStatusCache[provider.name]);
      return;
    }

    try {
      const response = await fetch(`/api/check-env-key?provider=${encodeURIComponent(provider.name)}`);
      const data = await response.json();
      const isSet = (data as { isSet: boolean }).isSet;

      // Cache the result
      providerEnvKeyStatusCache[provider.name] = isSet;
      setIsEnvKeySet(isSet);
    } catch (error) {
      console.error('Failed to check environment API key:', error);
      setIsEnvKeySet(false);
    }
  }, [provider.name]);

  useEffect(() => {
    checkEnvApiKey();
  }, [checkEnvApiKey]);

  const notifyKeysUpdated = () =>
    window.dispatchEvent(
      new CustomEvent<ApiKeysUpdatedDetail>(API_KEYS_UPDATED_EVENT, {
        detail: { apiKeys: {}, providerName: provider.name },
      }),
    );

  // In server mode the env-key endpoint counts the stored account key, so the cached answer goes stale on save/delete.
  const recheckEnvKey = () => {
    delete providerEnvKeyStatusCache[provider.name];
    void checkEnvApiKey();
  };

  const handleSave = async () => {
    if (serverActive) {
      if (!tempKey.trim()) {
        return;
      }

      try {
        await saveSecret(provider.name, tempKey);
      } catch {
        toast.error('Could not save the key to your account.');
        return;
      }

      setTempKey('');
      setIsEditing(false);
      recheckEnvKey();
      notifyKeysUpdated();

      return;
    }

    // Save to parent state
    setApiKey(tempKey);

    // Save to cookies
    const currentKeys = getApiKeysFromCookies();
    await writeKeysCookie({ ...currentKeys, [provider.name]: tempKey });

    setIsEditing(false);
  };

  const handleDelete = async () => {
    try {
      await removeSecret(provider.name);
    } catch {
      toast.error('Could not delete the key.');
      return;
    }

    recheckEnvKey();
    notifyKeysUpdated();
  };

  return (
    <div className="flex items-center justify-between py-3 px-1">
      <div className="flex items-center gap-2 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-bolt-elements-textSecondary">{provider?.name} API Key:</span>
          {!isEditing && (
            <div className="flex items-center gap-2">
              {serverActive && secret ? (
                secret.unreadable ? (
                  <>
                    <div className="i-ph:x-circle-fill text-red-500 w-4 h-4" />
                    <span className="text-xs text-red-500">Can't be read — enter it again</span>
                  </>
                ) : (
                  <>
                    <div className="i-ph:check-circle-fill text-green-500 w-4 h-4" />
                    <span className="text-xs text-green-500">{secret.last4 ? `Saved (…${secret.last4})` : 'Set'}</span>
                  </>
                )
              ) : apiKey ? (
                <>
                  <div className="i-ph:check-circle-fill text-green-500 w-4 h-4" />
                  <span className="text-xs text-green-500">Set via UI</span>
                </>
              ) : isEnvKeySet ? (
                <>
                  <div className="i-ph:check-circle-fill text-green-500 w-4 h-4" />
                  <span className="text-xs text-green-500">Set via environment variable</span>
                </>
              ) : (
                <>
                  <div className="i-ph:x-circle-fill text-red-500 w-4 h-4" />
                  <span className="text-xs text-red-500">Not Set (Please set via UI or ENV_VAR)</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {isEditing ? (
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={tempKey}
              placeholder="Enter API Key"
              onChange={(e) => setTempKey(e.target.value)}
              className="w-[300px] px-3 py-1.5 text-sm rounded border border-bolt-elements-borderColor 
                        bg-bolt-elements-prompt-background text-bolt-elements-textPrimary 
                        focus:outline-none focus:ring-2 focus:ring-bolt-elements-focus"
            />
            <IconButton
              onClick={handleSave}
              title="Save API Key"
              className="bg-green-500/10 hover:bg-green-500/20 text-green-500"
            >
              <div className="i-ph:check w-4 h-4" />
            </IconButton>
            <IconButton
              onClick={() => setIsEditing(false)}
              title="Cancel"
              className="bg-red-500/10 hover:bg-red-500/20 text-red-500"
            >
              <div className="i-ph:x w-4 h-4" />
            </IconButton>
          </div>
        ) : (
          <>
            {serverActive ? (
              <>
                <button
                  onClick={() => {
                    setTempKey('');
                    setIsEditing(true);
                  }}
                  className="text-xs px-2 py-1 rounded bg-blue-500/10 hover:bg-blue-500/20 text-blue-500"
                >
                  {secret ? 'Replace' : 'Add'}
                </button>
                {secret && (
                  <button
                    onClick={handleDelete}
                    className="text-xs px-2 py-1 rounded bg-red-500/10 hover:bg-red-500/20 text-red-500"
                  >
                    Delete
                  </button>
                )}
              </>
            ) : (
              <IconButton
                onClick={() => setIsEditing(true)}
                title="Edit API Key"
                className="bg-blue-500/10 hover:bg-blue-500/20 text-blue-500"
              >
                <div className="i-ph:pencil-simple w-4 h-4" />
              </IconButton>
            )}
            {provider?.getApiKeyLink && !(serverActive ? secret : apiKey) && (
              <IconButton
                onClick={() => window.open(provider?.getApiKeyLink)}
                title="Get API Key"
                className="bg-accent-500/10 hover:bg-accent-500/20 text-accent-500 flex items-center gap-2"
              >
                <span className="text-xs whitespace-nowrap">{provider?.labelForGetApiKey || 'Get API Key'}</span>
                <div className={`${provider?.icon || 'i-ph:key'} w-4 h-4`} />
              </IconButton>
            )}
          </>
        )}
      </div>
    </div>
  );
};
