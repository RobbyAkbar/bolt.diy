import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CapacityError, SandboxManager, type ManagerConfig } from '../src/manager.js';
import type { SandboxInfo, SandboxProvider, SandboxSpec } from '../src/provider.js';

const MIN = 60_000;
const config: ManagerConfig = {
  image: 'bolt-sandbox:latest',
  cpus: 1,
  memoryMb: 1536,
  pids: 512,
  maxPerUser: 1,
  maxGlobal: 3,
  idleStopMs: 30 * MIN,
  preemptIdleMs: 10 * MIN,
  volumeTtlMs: 30 * 24 * 60 * MIN,
};

function fakeProvider(initial: SandboxInfo[] = []) {
  const sandboxes = new Map(initial.map((s) => [s.id, { ...s }]));
  const volumes = new Set(initial.map((s) => s.id));

  return {
    sandboxes,
    volumes,
    ensure: vi.fn(async (spec: SandboxSpec) => {
      const createdVolume = !volumes.has(spec.id);
      volumes.add(spec.id);
      sandboxes.set(spec.id, { id: spec.id, owner: spec.owner, chatId: spec.chatId, running: true });

      return { createdVolume };
    }),
    stop: vi.fn(async (id: string) => {
      sandboxes.get(id)!.running = false;
    }),
    destroy: vi.fn(async (id: string, opts?: { removeVolume?: boolean }) => {
      sandboxes.delete(id);

      if (opts?.removeVolume) {
        volumes.delete(id);
      }
    }),
    exec: vi.fn(),
    connect: vi.fn(),
    list: vi.fn(async () => [...sandboxes.values()].map((s) => ({ ...s }))),
  } satisfies SandboxProvider & { sandboxes: Map<string, SandboxInfo>; volumes: Set<string> };
}

describe('SandboxManager', () => {
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    clock = 1_000_000;
  });

  it('creates the sandbox with the configured limits', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);

    expect(await m.openById('robby', 'sb-robby-1')).toEqual({
      id: 'sb-robby-1',
      workdir: '/home/project',
      fresh: true,
    });
    expect(provider.ensure).toHaveBeenCalledWith({
      id: 'sb-robby-1',
      owner: 'robby',
      chatId: 'sb-robby-1',
      image: 'bolt-sandbox:latest',
      cpus: 1,
      memoryBytes: 1536 * 1024 * 1024,
      pidsLimit: 512,
    });
  });

  it("stops the user's previous sandbox when they open another chat", async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    await m.openById('robby', 'sb-robby-1');
    await m.openById('robby', 'sb-robby-2');

    expect(provider.stop).toHaveBeenCalledWith('sb-robby-1');
  });

  it('preempts the longest-idle sandbox when full and someone idles past the threshold', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    await m.openById('a', 'sb-a-1');
    clock += 1 * MIN;
    await m.openById('b', 'sb-b-1');
    clock += 1 * MIN;
    await m.openById('c', 'sb-c-1');
    clock += 11 * MIN;
    m.touch('sb-c-1');

    await m.openById('d', 'sb-d-1');

    expect(provider.stop).toHaveBeenCalledTimes(1);
    expect(provider.stop).toHaveBeenCalledWith('sb-a-1');
  });

  it('refuses with a clear message when full and everyone is active', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    await m.openById('a', 'sb-a-1');
    await m.openById('b', 'sb-b-1');
    await m.openById('c', 'sb-c-1');
    clock += 5 * MIN;

    await expect(m.openById('d', 'sb-d-1')).rejects.toThrow(
      new CapacityError('All 3 sandboxes are busy. Try again in a few minutes.'),
    );
    expect(provider.stop).not.toHaveBeenCalled();
  });

  it('sweep stops idle sandboxes and removes volumes unused for 30 days', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    const { id } = await m.openById('robby', 'sb-robby-1');

    clock += 31 * MIN;
    await m.sweep();
    expect(provider.stop).toHaveBeenCalledWith(id);

    clock += 31 * 24 * 60 * MIN;
    await m.sweep();
    expect(provider.destroy).toHaveBeenCalledWith(id, { removeVolume: true });
  });

  it('does not exceed the global limit when opens race', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    const results = await Promise.allSettled(['a', 'b', 'c', 'd'].map((u) => m.openById(u, `sb-${u}-1`)));

    expect(provider.ensure).toHaveBeenCalledTimes(3);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('keeps the real stop time across restarts so volume GC still happens', async () => {
    const stoppedAt = clock - 31 * 24 * 60 * MIN;
    const provider = fakeProvider([{ id: 'old', owner: 'robby', chatId: '1', running: false, stoppedAt }]);
    const m = new SandboxManager(provider, config, now);
    await m.init();
    await m.sweep();

    expect(provider.destroy).toHaveBeenCalledWith('old', { removeVolume: true });
  });

  it('adopts existing sandboxes on init', async () => {
    const provider = fakeProvider([{ id: 'x', owner: 'robby', chatId: '9', running: true }]);
    const m = new SandboxManager(provider, config, now);
    await m.init();

    expect(m.info('x')).toEqual({ id: 'x', owner: 'robby', chatId: '9', running: true });
  });

  it('openById uses the given id and reports a fresh volume until settle', async () => {
    const m = new SandboxManager(fakeProvider(), config, now);

    expect(await m.openById('u1', 'aaaaaaaaaaaaaaaa')).toEqual({
      id: 'aaaaaaaaaaaaaaaa',
      workdir: '/home/project',
      fresh: true,
    });
    expect((await m.openById('u1', 'aaaaaaaaaaaaaaaa')).fresh).toBe(true);
    m.settle('aaaaaaaaaaaaaaaa');
    expect((await m.openById('u1', 'aaaaaaaaaaaaaaaa')).fresh).toBe(false);
  });

  it('assign moves the quota to the lease holder', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now);
    await m.openById('a', 'p1');
    m.assign('p1', 'b');
    await m.openById('b', 'p2');

    expect(provider.stop).toHaveBeenCalledWith('p1');
  });

  it('sweep keeps only the volume of a sandbox the app still wants: container and network are freed', async () => {
    const provider = fakeProvider();
    const retain = vi.fn(async () => true);
    const m = new SandboxManager(provider, config, now, retain);
    await m.openById('a', 'p1');
    m.settle('p1');
    clock += 31 * MIN;
    await m.sweep();
    clock += 31 * 24 * 60 * MIN;
    await m.sweep();
    clock += MIN;
    await m.sweep();

    expect(retain).toHaveBeenCalledTimes(1);
    expect(provider.destroy).toHaveBeenCalledTimes(1);
    expect(provider.destroy).toHaveBeenCalledWith('p1', { removeVolume: false });
    expect(provider.volumes.has('p1')).toBe(true);
    expect(m.has('p1')).toBe(false);

    // Reopening recreates the container on the kept volume, which is not fresh.
    expect(await m.openById('a', 'p1')).toEqual({ id: 'p1', workdir: '/home/project', fresh: false });
  });

  it('a kept volume that was never restored still reports fresh when reopened', async () => {
    const provider = fakeProvider();
    const m = new SandboxManager(provider, config, now, async () => true);
    await m.openById('a', 'p1');
    clock += 31 * MIN;
    await m.sweep();
    clock += 31 * 24 * 60 * MIN;
    await m.sweep();

    expect((await m.openById('a', 'p1')).fresh).toBe(true);
  });

  it('a throwing retain keeps that volume and the sweep still reaches the others', async () => {
    const provider = fakeProvider();
    const retain = vi.fn(async (id: string) => {
      if (id === 'p1') {
        throw new Error('app unreachable');
      }

      return false;
    });
    const m = new SandboxManager(provider, { ...config, maxPerUser: 5 }, now, retain);
    await m.openById('a', 'p1');
    await m.openById('a', 'p2');
    clock += 31 * MIN;
    await m.sweep();
    clock += 31 * 24 * 60 * MIN;
    await m.sweep();

    expect(provider.destroy).toHaveBeenCalledTimes(2);
    expect(provider.destroy).toHaveBeenCalledWith('p1', { removeVolume: false });
    expect(provider.destroy).toHaveBeenCalledWith('p2', { removeVolume: true });
    expect(provider.volumes.has('p1')).toBe(true);
  });
});
