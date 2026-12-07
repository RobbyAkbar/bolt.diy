import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteAllApiKeys } from './deleteAllApiKeys';
import { keysEnabled, secretsStore, userSettingsMode } from '~/lib/stores/userSettings';

const mocks = vi.hoisted(() => ({ removeSecret: vi.fn(), success: vi.fn(), error: vi.fn(), removeCookie: vi.fn() }));

vi.mock('~/lib/stores/userSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/stores/userSettings')>()),
  removeSecret: mocks.removeSecret,
}));
vi.mock('react-toastify', () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock('~/lib/api/secure-cookies', () => ({ removeSecureCookie: mocks.removeCookie }));

const info = { last4: 'a1b2', unreadable: false, updatedAt: 'x' };

describe('deleteAllApiKeys', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.removeSecret.mockResolvedValue(undefined);
    userSettingsMode.set('server');
    keysEnabled.set(true);
    secretsStore.set({ OpenAI: info, Anthropic: info });
  });

  it('removes every account key and reports success', async () => {
    expect(await deleteAllApiKeys()).toBe(true);
    expect(mocks.removeSecret.mock.calls.map((c) => c[0])).toEqual(['OpenAI', 'Anthropic']);
    expect(mocks.removeCookie).toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalled();
  });

  it('reports the failure count and no success when one fails', async () => {
    mocks.removeSecret.mockRejectedValueOnce(new Error('x'));
    expect(await deleteAllApiKeys()).toBe(false);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith('Could not delete 1 of 2 API keys.');
  });

  it('local mode only clears the cookie', async () => {
    userSettingsMode.set('local');
    expect(await deleteAllApiKeys()).toBe(true);
    expect(mocks.removeSecret).not.toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalled();
  });
});
