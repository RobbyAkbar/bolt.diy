import { describe, expect, it, vi } from 'vitest';
import { audit, listAudit } from './audit';
import type { SessionUser } from './auth';
import { getOrgSetting, setOrgSetting } from './settings';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const user = { userId: 'u1', name: 'Erik' } as SessionUser;

describe('audit', () => {
  it('writes one row with actor, target, and JSON detail', async () => {
    const db = createTestD1();
    await audit({ db, user }, null, {
      action: 'user.role_changed',
      targetType: 'user',
      targetId: 'u2',
      detail: { from: 'business', to: 'developer' },
    });
    expect(
      await db.prepare('SELECT actor_id, actor_name, action, target_type, target_id, detail FROM audit_log').first(),
    ).toEqual({
      actor_id: 'u1',
      actor_name: 'Erik',
      action: 'user.role_changed',
      target_type: 'user',
      target_id: 'u2',
      detail: '{"from":"business","to":"developer"}',
    });
  });

  it('never throws even when the DB fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const broken = {
      prepare: () => {
        throw new Error('db down');
      },
    } as unknown as D1Database;
    await expect(audit({ db: broken, user: null }, null, { action: 'x.y' })).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('never throws when detail cannot be serialised', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = createTestD1();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(audit({ db, user }, null, { action: 'x.y', detail: cyclic })).resolves.toBeUndefined();
    spy.mockRestore();
  });

  it('listAudit: filters by action, newest first, before cursor', async () => {
    const db = createTestD1();
    await audit({ db, user }, null, { action: 'a.one' });
    await audit({ db, user }, null, { action: 'b.two' });
    await audit({ db, user }, null, { action: 'a.one' });
    await audit({ db, user }, null, { action: 'a.one' });

    expect((await listAudit(db, { action: 'a.one', limit: 10 })).map((r) => r.id)).toEqual([4, 3, 1]);

    const page1 = await listAudit(db, { limit: 2 });
    expect(page1.map((r) => r.id)).toEqual([4, 3]);

    const page2 = await listAudit(db, { limit: 2, before: page1[page1.length - 1].id });
    expect(page2.map((r) => r.id)).toEqual([2, 1]);
    expect(page2[0]).toMatchObject({ action: 'b.two', actorId: 'u1', actorName: 'Erik', detail: null });
  });

  it('listAudit: clamps limit to an integer in 1-500 and ignores a non-finite cursor', async () => {
    const db = createTestD1();

    for (let i = 0; i < 3; i++) {
      await audit({ db, user }, null, { action: 'a.b' });
    }

    expect(await listAudit(db, { limit: -1 })).toHaveLength(1);
    expect(await listAudit(db, { limit: NaN })).toHaveLength(1);
    expect(await listAudit(db, { limit: 2.9 })).toHaveLength(2);
    expect(await listAudit(db, { limit: 100000 })).toHaveLength(3);
    expect(await listAudit(db, { limit: 10, before: NaN })).toHaveLength(3);
  });

  it('listAudit: actor matches actor_id or actor_name exactly', async () => {
    const db = createTestD1();
    await audit({ db, user }, null, { action: 'a.b' });
    await audit({ db, user: { userId: 'u9', name: 'Zed' } as SessionUser }, null, { action: 'a.b' });
    expect(await listAudit(db, { actor: 'Erik', limit: 10 })).toHaveLength(1);
    expect(await listAudit(db, { actor: 'u9', limit: 10 })).toHaveLength(1);
    expect(await listAudit(db, { actor: 'Er', limit: 10 })).toHaveLength(0);
  });

  it('listAudit: filters by from/to timestamp', async () => {
    const db = createTestD1();
    await audit({ db, user }, null, { action: 'a.b' });

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    expect(await listAudit(db, { from: future, limit: 10 })).toHaveLength(0);
    expect(await listAudit(db, { to: past, limit: 10 })).toHaveLength(0);
    expect(await listAudit(db, { from: past, to: future, limit: 10 })).toHaveLength(1);
  });
});

describe('org settings', () => {
  it('set then get returns the JSON value; missing key returns null', async () => {
    const db = createTestD1();
    expect(await getOrgSetting(db, 'llm')).toBeNull();
    await setOrgSetting(db, 'llm', { mode: 'byok' }, 'u1');
    expect(await getOrgSetting(db, 'llm')).toEqual({ mode: 'byok' });
    await setOrgSetting(db, 'llm', { mode: 'managed' }, 'u2');
    expect(await getOrgSetting(db, 'llm')).toEqual({ mode: 'managed' });
  });
});
