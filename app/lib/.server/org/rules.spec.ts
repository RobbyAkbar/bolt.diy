import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LLM_POLICY } from './model-policy';
import { loadOrgRules, publicStartersAllowed } from './rules';
import { setOrgSetting } from './settings';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

let db: D1Database;

const serverCtx = (d: D1Database) =>
  ({
    cloudflare: { env: { AUTH_USER_HEADER: 'X-Auth-User', USAGE_DB: d, HISTORY_BLOBS: {} as R2Bucket } },
  }) as unknown as UsageContext;

beforeEach(() => {
  vi.stubEnv('AUTH_PROVIDER', '');
  db = createTestD1();
});

describe('loadOrgRules', () => {
  it('reads org_settings rules in server mode', async () => {
    await setOrgSetting(db, 'rules', 'Aturan A', 'admin-1');
    expect(await loadOrgRules(serverCtx(db))).toBe('Aturan A');
  });

  it('blank rules count as none', async () => {
    await setOrgSetting(db, 'rules', '   ', 'admin-1');
    expect(await loadOrgRules(serverCtx(db))).toBeNull();
  });

  it('no rules row counts as none', async () => {
    expect(await loadOrgRules(serverCtx(db))).toBeNull();
  });

  it('outside server mode it never touches a database', async () => {
    expect(await loadOrgRules({ cloudflare: { env: {} } } as UsageContext)).toBeNull();
  });
});

describe('publicStartersAllowed', () => {
  it('allowed in byok, hidden in org until the admin switches them on', async () => {
    expect(await publicStartersAllowed(db, { ...DEFAULT_LLM_POLICY, mode: 'byok' })).toBe(true);
    expect(await publicStartersAllowed(db, { ...DEFAULT_LLM_POLICY, mode: 'org' })).toBe(false);
    await setOrgSetting(db, 'templates', { publicStarters: true }, 'admin-1');
    expect(await publicStartersAllowed(db, { ...DEFAULT_LLM_POLICY, mode: 'org' })).toBe(true);
  });
});
