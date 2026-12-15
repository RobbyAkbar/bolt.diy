import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease, heartbeatLease, releaseLease, takeoverLease } from './leases';
import { createProject, activeLease, getProject, updateProject, type Project } from './store';
import { projectsKit } from './test-kit';

const T0 = Date.parse('2026-12-14T00:00:00.000Z');

let db: D1Database;
let p: Project;

beforeEach(async () => {
  const kit = await projectsKit();
  db = kit.db;
  p = await createProject(db, { name: 'Gudang', ownerId: (await kit.user('ani')).userId });
});

afterEach(() => vi.unstubAllEnvs());

describe('workspace lease', () => {
  it('acquire takes an empty lease for 3 minutes', async () => {
    expect(await acquireLease(db, p.id, 'a', T0)).toEqual({ userId: 'a', expiresAt: '2026-12-14T00:03:00.000Z' });
  });

  it('a second user is refused while active and succeeds after expiry', async () => {
    await acquireLease(db, p.id, 'a', T0);
    expect(await acquireLease(db, p.id, 'b', T0 + 179_999)).toBeNull();
    expect(await acquireLease(db, p.id, 'b', T0 + 180_000)).toMatchObject({ userId: 'b' });
  });

  it('heartbeat extends only for the holder and never takes a lease', async () => {
    expect(await heartbeatLease(db, p.id, 'a', T0)).toBeNull();
    await acquireLease(db, p.id, 'a', T0);
    expect(await heartbeatLease(db, p.id, 'a', T0 + 60_000)).toEqual({
      userId: 'a',
      expiresAt: '2026-12-14T00:04:00.000Z',
    });
    expect(await heartbeatLease(db, p.id, 'b', T0 + 60_000)).toBeNull();
  });

  it('a sleeping holder past the limit gets the lease back unless it was taken over', async () => {
    await acquireLease(db, p.id, 'a', T0);
    expect(await heartbeatLease(db, p.id, 'a', T0 + 600_000)).toMatchObject({ userId: 'a' });
    await takeoverLease(db, p.id, 'b', T0 + 600_001);
    expect(await heartbeatLease(db, p.id, 'a', T0 + 600_002)).toBeNull();
  });

  it('takeover replaces the active holder and reports it; release is own-only; archived projects cannot be held', async () => {
    await acquireLease(db, p.id, 'a', T0);
    expect(await takeoverLease(db, p.id, 'b', T0 + 1)).toMatchObject({ previous: 'a', lease: { userId: 'b' } });
    await releaseLease(db, p.id, 'a');
    expect(activeLease((await getProject(db, p.id))!, T0 + 2)).toMatchObject({ userId: 'b' });
    await releaseLease(db, p.id, 'b');
    expect(activeLease((await getProject(db, p.id))!, T0 + 2)).toBeNull();
    await updateProject(db, p.id, { archived: true });
    expect(await acquireLease(db, p.id, 'a', T0 + 3)).toBeNull();
  });
});
