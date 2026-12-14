import Cookies from 'js-cookie';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import { Dialog, DialogDescription, DialogRoot, DialogTitle } from '~/components/ui/Dialog';
import { Select } from '~/components/ui/Select';
import { API_KEYS_UPDATED_EVENT, type ApiKeysUpdatedDetail } from '~/lib/api/apiKeys';
import { setSecureCookie } from '~/lib/api/secure-cookies';
import { getAll, isServerHistory, openDatabase } from '~/lib/persistence/db';
import { fetchUserSettings } from '~/lib/persistence/serverSettings';
import type { MCPConfig } from '~/lib/services/mcpService';
import { nextOnboardingStep } from '~/lib/stores/llmPolicy';
import { useMCPStore } from '~/lib/stores/mcp';
import { DEFAULT_AVATARS, DEFAULT_AVATAR, updateProfile } from '~/lib/stores/profile';
import { useSession } from '~/lib/stores/session';
import { providersStore, updateProviderSettings } from '~/lib/stores/settings';
import { setTheme, themeStore } from '~/lib/stores/theme';
import { initUserSettings, saveSecret, serverKeysActive } from '~/lib/stores/userSettings';
import { THEMES, type Theme } from '~/types/theme';
import { PROVIDER_LIST } from '~/utils/constants';

const COMPLETED_KEY = 'bolt_onboarding_completed';
const EMPTY_MCP_CONFIG = { mcpServers: {} };

export function FirstRunOnboarding() {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState<string>(DEFAULT_AVATAR);
  const [providerName, setProviderName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [mcpText, setMcpText] = useState(JSON.stringify(EMPTY_MCP_CONFIG, null, 2));
  const [selectedTheme, setSelectedTheme] = useState<Theme>(() => themeStore.get());

  const [interfaceOptions, setInterfaceOptions] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('bolt_interface_options') || '{}');
      return {
        accentIntensity: typeof saved.accentIntensity === 'number' ? saved.accentIntensity : 50,
        cornerRadius: ['sharp', 'soft', 'round'].includes(saved.cornerRadius) ? saved.cornerRadius : 'soft',
        compactMode: Boolean(saved.compactMode),
        animatedTransitions: saved.animatedTransitions !== false,
      };
    } catch {
      return { accentIntensity: 50, cornerRadius: 'soft', compactMode: false, animatedTransitions: true };
    }
  });

  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const initializeMcp = useMCPStore((store) => store.initialize);
  const updateMcpSettings = useMCPStore((store) => store.updateSettings);
  const mcpInitialized = useMCPStore((store) => store.isInitialized);
  const stepTitles = useMemo(() => ['Your profile', 'Connect an AI provider', 'MCP servers', 'Appearance'], []);
  const skipProvider = useSession().me?.features.orgModels === true;
  const shownTitles = skipProvider ? stepTitles.filter((_, index) => index !== 1) : stepTitles;
  const shownStep = skipProvider && step > 1 ? step - 1 : step;

  useEffect(() => {
    let active = true;

    const checkFirstRun = async () => {
      // Smoke tests can bypass the first-run modal without changing saved setup state.
      const searchParams = new URLSearchParams(window.location.search);

      if (searchParams.get('skipOnboarding') === 'true' || searchParams.get('smokeTest') === 'true') {
        return;
      }

      if (localStorage.getItem(COMPLETED_KEY)) {
        return;
      }

      try {
        const storedProfile = localStorage.getItem('bolt_profile');
        const profile = storedProfile ? (JSON.parse(storedProfile) as { username?: string }) : undefined;

        const hasExistingSetup = Boolean(
          profile?.username ||
          localStorage.getItem('bolt_theme') ||
          localStorage.getItem('provider_settings') ||
          localStorage.getItem('bolt_user_profile') ||
          Cookies.get('apiKeys'),
        );

        const db = await openDatabase();
        const existingChats = db ? await getAll(db) : [];

        // Signed in: settings or keys saved on the account count as an earlier setup from another browser.
        const hasAccountSetup =
          db && isServerHistory(db)
            ? await fetchUserSettings().then(
                ({ settings, secrets }) => settings !== null || Object.keys(secrets).length > 0,
                () => false,
              )
            : false;

        if (!active) {
          return;
        }

        if (hasExistingSetup || hasAccountSetup || existingChats.length > 0) {
          localStorage.setItem(COMPLETED_KEY, 'true');
          return;
        }

        setOpen(true);
      } catch (err) {
        console.error('Could not check first-run setup state:', err);

        if (active) {
          setOpen(true);
        }
      }
    };
    void checkFirstRun();

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (open && !mcpInitialized) {
      void initializeMcp();
    }
  }, [open, mcpInitialized, initializeMcp]);

  const finish = () => {
    localStorage.setItem(COMPLETED_KEY, 'true');
    setOpen(false);
  };

  const saveApiKey = async () => {
    await initUserSettings();

    const trimmedKey = apiKey.trim();

    if (providerName && trimmedKey && serverKeysActive()) {
      try {
        await saveSecret(providerName, trimmedKey);
        window.dispatchEvent(
          new CustomEvent<ApiKeysUpdatedDetail>(API_KEYS_UPDATED_EVENT, { detail: { apiKeys: {}, providerName } }),
        );
      } catch {
        toast.error('Could not save the key to your account.');
      }
    } else if (providerName && trimmedKey) {
      const current = Cookies.get('apiKeys');

      let keys: Record<string, string> = {};

      try {
        keys = current ? (JSON.parse(current) as Record<string, string>) : {};
      } catch {
        keys = {};
      }

      const apiKeys = { ...keys, [providerName]: trimmedKey };
      setSecureCookie('apiKeys', JSON.stringify(apiKeys), { expires: 365 });
      window.dispatchEvent(
        new CustomEvent<ApiKeysUpdatedDetail>(API_KEYS_UPDATED_EVENT, { detail: { apiKeys, providerName } }),
      );
    }

    /*
     * Onboarding is an explicit provider selection step. Start with every
     * provider disabled and enable only the selected provider when a key was
     * supplied. Users can enable additional providers later in Settings.
     */
    const currentProviders = providersStore.get();
    Object.keys(currentProviders).forEach((name) => {
      updateProviderSettings(name, { enabled: name === providerName && Boolean(apiKey.trim()) });
    });

    const providerSettings = providersStore.get();
    Cookies.set(
      'providers',
      JSON.stringify(
        Object.fromEntries(Object.entries(providerSettings).map(([name, provider]) => [name, provider.settings])),
      ),
    );
  };

  const next = async () => {
    setError('');

    if (step === 0 && name.trim()) {
      updateProfile({ username: name.trim(), avatar });
    } else if (step === 0) {
      updateProfile({ avatar });
    }

    if (step === 1) {
      await saveApiKey();
    }

    if (step === 2) {
      try {
        const config = JSON.parse(mcpText) as MCPConfig;

        if (!config || typeof config.mcpServers !== 'object' || config.mcpServers === null) {
          throw new Error('Configuration must include an mcpServers object.');
        }

        setSaving(true);

        const currentSettings = useMCPStore.getState().settings;
        await updateMcpSettings({ ...currentSettings, mcpConfig: config });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save MCP configuration.');
        setSaving(false);

        return;
      }
      setSaving(false);
    }

    if (step === 3) {
      setTheme(selectedTheme);
      localStorage.setItem('bolt_interface_options', JSON.stringify(interfaceOptions));

      const root = document.documentElement;
      root.dataset.accentIntensity = String(interfaceOptions.accentIntensity);
      root.style.setProperty('--interface-accent-strength', `${interfaceOptions.accentIntensity}%`);
      root.dataset.cornerRadius = interfaceOptions.cornerRadius;
      root.dataset.compactMode = String(interfaceOptions.compactMode);
      root.dataset.animatedTransitions = String(interfaceOptions.animatedTransitions);
    }

    if (step >= 3) {
      finish();
    } else {
      setStep((current) => nextOnboardingStep(current, 1, skipProvider));
    }
  };

  if (!open) {
    return null;
  }

  return (
    <DialogRoot
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          setOpen(true);
        }
      }}
    >
      <Dialog
        backdropClassName="!bg-[#09080f]/80 !backdrop-blur-md bg-[radial-gradient(ellipse_at_top,_rgba(217,80,12,0.16),_transparent_55%)]"
        className="w-[min(560px,calc(100vw-2rem))] max-h-[90vh] overflow-y-auto !rounded-xl !border-[#302e39] !bg-[#1b1a22] p-6 !text-[#f4f1fa]"
        showCloseButton={false}
      >
        <div className="mb-5">
          <div className="mb-2 text-xs font-medium text-[#a09baa]">
            Step {shownStep + 1} of {shownTitles.length}
            {skipProvider && ` · ${shownTitles[shownStep]}`}
          </div>
          <div className="mb-3 flex gap-1" aria-hidden="true">
            {shownTitles.map((title, index) => (
              <span
                key={title}
                className={`h-1 flex-1 rounded-full ${index <= shownStep ? 'bg-[#D9500C]' : 'bg-[#393641]'}`}
              />
            ))}
          </div>
          <DialogTitle className="text-xl font-semibold !text-[#f4f1fa]">Welcome to RakIT</DialogTitle>
          <DialogDescription className="mt-1 text-sm !text-[#a09baa]">
            Let’s get your workspace ready. Optional details can be left blank and changed later in Settings.
          </DialogDescription>
        </div>

        {step === 0 && (
          <div className="space-y-3">
            <label className="block text-sm font-medium" htmlFor="onboarding-name">
              What should we call you?
            </label>
            <input
              id="onboarding-name"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Your name"
              className="w-full rounded-md border border-[#302e39] bg-[#121116] px-3 py-2 text-sm text-[#f4f1fa] outline-none focus:border-[#D9500C]"
            />
            <div>
              <span className="mb-2 block text-sm font-medium">Choose an avatar</span>
              <div className="flex flex-wrap items-center gap-3">
                {DEFAULT_AVATARS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    aria-label={`Use ${preset.name} avatar`}
                    aria-pressed={avatar === preset.src}
                    onClick={() => setAvatar(preset.src)}
                    className={`h-14 w-14 overflow-hidden rounded-full border-2 ${avatar === preset.src ? 'border-[#D9500C] ring-2 ring-[#D9500C]/40' : 'border-[#393641]'}`}
                  >
                    <img src={preset.src} alt="" className="h-full w-full object-cover" />
                  </button>
                ))}
                <label className="flex h-14 cursor-pointer items-center rounded-md border border-dashed border-[#393641] px-3 text-xs text-[#a09baa] hover:bg-[#25232d]">
                  <input
                    type="file"
                    accept="image/*"
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0];

                      if (!file) {
                        return;
                      }

                      if (!file.type.startsWith('image/')) {
                        setError('Choose an image file.');
                        return;
                      }

                      if (file.size > 2 * 1024 * 1024) {
                        setError('Choose an image smaller than 2 MB.');
                        return;
                      }

                      const reader = new FileReader();

                      reader.onload = () => {
                        if (typeof reader.result === 'string') {
                          setAvatar(reader.result);
                          setError('');
                        } else {
                          setError('Could not read that image.');
                        }
                      };
                      reader.onerror = () => setError('Could not read that image.');
                      reader.readAsDataURL(file);
                      event.target.value = '';
                    }}
                  />
                  Upload image
                </label>
                {avatar.startsWith('data:image/') && (
                  <img
                    src={avatar}
                    alt="Uploaded avatar preview"
                    className="h-14 w-14 rounded-full border border-[#393641] object-cover"
                  />
                )}
              </div>
              {error && (
                <p role="alert" className="mt-2 text-xs text-red-500">
                  {error}
                </p>
              )}
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-3">
            <p className="text-sm text-[#a09baa]">
              Choose a provider and add its API key to start building. You can skip this and enable providers later in
              Settings, then add their keys from the prompt box.
            </p>
            <label className="block text-sm font-medium" htmlFor="onboarding-provider">
              AI provider
            </label>
            <Select
              id="onboarding-provider"
              value={providerName}
              onValueChange={setProviderName}
              className="!rounded-md !border-[#302e39] !bg-[#121116] !text-[#f4f1fa]"
              contentClassName="!border-[#302e39] !bg-[#1b1a22] [&_[role=menuitemradio]]:!text-[#f4f1fa]"
              options={[
                { value: '', label: 'None for now' },
                ...PROVIDER_LIST.map((provider) => ({ value: provider.name, label: provider.name })),
              ]}
            />
            <label className="block text-sm font-medium" htmlFor="onboarding-api-key">
              API key
            </label>
            <input
              id="onboarding-api-key"
              type="password"
              autoComplete="new-password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="Paste your API key"
              className="w-full rounded-md border border-[#302e39] bg-[#121116] px-3 py-2 text-sm text-[#f4f1fa] outline-none focus:border-[#D9500C]"
            />
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            <p className="text-sm text-[#a09baa]">
              Add MCP server configuration as JSON. You can leave this empty and set it up later in Settings.
            </p>
            <label className="block text-sm font-medium" htmlFor="onboarding-mcp">
              MCP configuration
            </label>
            <textarea
              id="onboarding-mcp"
              spellCheck={false}
              value={mcpText}
              onChange={(event) => setMcpText(event.target.value)}
              rows={9}
              className="w-full resize-y rounded-md border border-[#302e39] bg-[#121116] px-3 py-2 font-mono text-xs text-[#f4f1fa] outline-none focus:border-[#D9500C]"
            />
            {error && (
              <p role="alert" className="text-sm text-red-500">
                {error}
              </p>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium" htmlFor="onboarding-theme">
                Color theme
              </label>
              <Select
                id="onboarding-theme"
                value={selectedTheme}
                onValueChange={setSelectedTheme}
                className="!rounded-md !border-[#302e39] !bg-[#121116] !text-[#f4f1fa]"
                contentClassName="!border-[#302e39] !bg-[#1b1a22] [&_[role=menuitemradio]]:!text-[#f4f1fa]"
                options={(['light', 'dark'] as const).flatMap((mode) =>
                  THEMES.filter((theme) => theme.mode === mode).map((theme) => ({
                    value: theme.id as Theme,
                    label: theme.name,
                    group: `${mode[0].toUpperCase()}${mode.slice(1)} themes`,
                  })),
                )}
              />
            </div>

            <div className="rounded-md bg-[#22212a] p-3">
              <label className="flex items-center justify-between gap-3 text-sm">
                <span>
                  Accent intensity <span className="text-[#a09baa]">({interfaceOptions.accentIntensity}%)</span>
                </span>
                <input
                  aria-label="Accent intensity"
                  type="range"
                  min="0"
                  max="100"
                  value={interfaceOptions.accentIntensity}
                  onChange={(event) =>
                    setInterfaceOptions({ ...interfaceOptions, accentIntensity: Number(event.target.value) })
                  }
                  className="w-1/2 accent-[#D9500C]"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-md bg-[#22212a] p-3">
              <span className="text-sm">Corner radius</span>
              <div className="flex gap-1" role="group" aria-label="Corner radius">
                {(['sharp', 'soft', 'round'] as const).map((radius) => (
                  <button
                    key={radius}
                    type="button"
                    aria-pressed={interfaceOptions.cornerRadius === radius}
                    onClick={() => setInterfaceOptions({ ...interfaceOptions, cornerRadius: radius })}
                    className={`appearance-none rounded-md px-2 py-1 text-xs capitalize ${interfaceOptions.cornerRadius === radius ? 'bg-[#D9500C] text-white' : 'bg-[#302e39] text-[#b8b3c2]'}`}
                  >
                    {radius}
                  </button>
                ))}
              </div>
            </div>

            {(
              [
                ['compactMode', 'Compact mode', 'Tighter spacing in lists'],
                ['animatedTransitions', 'Animated transitions', 'Smooth theme switching'],
              ] as const
            ).map(([key, label, description]) => (
              <label
                key={key}
                className="flex cursor-pointer items-center justify-between gap-3 rounded-md bg-[#22212a] p-3"
              >
                <span>
                  <span className="block text-sm">{label}</span>
                  <span className="text-xs text-[#a09baa]">{description}</span>
                </span>
                <input
                  type="checkbox"
                  checked={interfaceOptions[key]}
                  onChange={(event) => setInterfaceOptions({ ...interfaceOptions, [key]: event.target.checked })}
                  className="h-4 w-4 accent-[#D9500C]"
                />
              </label>
            ))}
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <div className="flex gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((current) => nextOnboardingStep(current, -1, skipProvider))}
                className="appearance-none rounded-md border border-[#393641] bg-[#302e39] px-4 py-2 text-sm text-[#eeeaf5] hover:bg-[#3b3846] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9500C]"
              >
                Back
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void next()}
              className="rounded-md bg-[#D9500C] px-4 py-2 text-sm font-medium text-white hover:bg-[#F26516] disabled:opacity-60"
            >
              {saving ? 'Saving…' : step === 3 ? 'Finish setup' : 'Continue'}
            </button>
          </div>
        </div>
      </Dialog>
    </DialogRoot>
  );
}
