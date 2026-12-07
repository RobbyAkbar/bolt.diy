import { readFileSync } from 'node:fs';
import { atom } from 'nanostores';
import { describe, expect, it, vi } from 'vitest';
import { RunStore } from './run';
import { parseRunStatus, runCommand, type RunStatus } from '~/lib/run/types';
import type { Runtime } from '~/lib/runtime-adapter';
import { runtimeKind } from '~/lib/runtime-adapter/choice';

const fixture = JSON.parse(readFileSync(new URL('../run/__fixtures__/status.json', import.meta.url), 'utf8'));
const status = (over: Partial<RunStatus> = {}): RunStatus => ({ runner: '1', config: 'ok', processes: [], ...over });

function setup(kind: 'remote' | 'webcontainer' = 'remote', exec = vi.fn()) {
  let emit: (s: unknown) => void = () => undefined;

  const on = vi.fn((_event: string, cb: (s: unknown) => void) => {
    emit = cb;
    return () => undefined;
  });

  runtimeKind.set(kind);

  const generation = atom(0);
  const preferredPort = atom<number | undefined>(undefined);
  const store = new RunStore(Promise.resolve({ on, exec } as unknown as Runtime), generation, preferredPort);

  return {
    store,
    on,
    exec,
    generation,
    preferredPort,
    emit: (s: unknown) => emit(s),
    ready: () => new Promise((r) => setTimeout(r, 0)),
  };
}

const proc = (out: string, code: number) => ({
  output: new ReadableStream<string>({
    start(c) {
      c.enqueue(out);
      c.close();
    },
  }),
  exit: Promise.resolve(code),
  kill: () => undefined,
});

describe('RunStore', () => {
  it('parses the fixture', () => {
    expect(parseRunStatus(fixture)).toEqual(fixture);
    expect(parseRunStatus({ runner: '1', config: 'bogus', processes: [] })).toBeUndefined();
    expect(parseRunStatus({ runner: '1', config: 'ok', processes: [{ name: 'a', state: 'nope' }] })).toBeUndefined();
    expect(parseRunStatus(null)).toBeUndefined();
  });

  it('subscribes once the runtime resolves even if runtimeKind was webcontainer at construction', async () => {
    let emit: (s: unknown) => void = () => undefined;

    const on = vi.fn((_e: string, cb: (s: unknown) => void) => ((emit = cb), () => undefined));

    let resolve!: (r: Runtime) => void;
    runtimeKind.set('webcontainer');

    const store = new RunStore(new Promise<Runtime>((r) => (resolve = r)), atom(0));
    runtimeKind.set('remote');
    resolve({ on } as unknown as Runtime);
    await new Promise((r) => setTimeout(r, 0));
    emit(fixture);

    expect(store.status.get()).toEqual(fixture);
  });

  it('leaves status undefined on a runtime whose run-status is a no-op', async () => {
    const t = setup('webcontainer');
    await t.ready();

    expect(t.store.status.get()).toBeUndefined();
  });

  it('updates status from run-status events', async () => {
    const t = setup();
    await t.ready();
    t.emit(fixture);
    expect(t.store.status.get()).toEqual(fixture);
    t.emit({ junk: true });
    expect(t.store.status.get()).toEqual(fixture);
  });

  /*
   * Loading a chat bumps the generation after the sandbox already pushed its status, and the service only pushes again
   * on a change; a Remote page never switches sandboxes without a reload, so the status stays valid.
   */
  it('keeps the run status when the project generation changes', async () => {
    const t = setup();
    await t.ready();
    t.emit(fixture);
    t.store.logTarget.set('web');
    t.generation.set(1);
    expect(t.store.status.get()).toEqual(fixture);
    expect(t.store.logTarget.get()).toBeUndefined();
  });

  it('run(up) executes "rakit-run up --json --wait 0"', async () => {
    const exec = vi.fn().mockResolvedValue(proc(JSON.stringify(fixture), 0));
    const t = setup('remote', exec);
    await t.store.run('up');
    expect(exec).toHaveBeenCalledWith('rakit-run up --json --wait 0');
  });

  it('run rejects with the output, or a hint when the runner is missing', async () => {
    const t = setup('remote', vi.fn().mockResolvedValueOnce(proc('boom', 1)).mockResolvedValueOnce(proc('', 127)));
    await expect(t.store.run('up')).rejects.toThrow('boom');
    await expect(t.store.run('up')).rejects.toThrow('not installed');
  });

  it('run resolves with the status, also when a failing exit still carries one', async () => {
    const t = setup('remote', vi.fn().mockResolvedValue(proc(`x\n${JSON.stringify(fixture)}\n`, 1)));
    await expect(t.store.run('restart', ['api'])).resolves.toEqual(fixture);
  });

  it('runCommand rejects bad names', () => {
    expect(() => runCommand('up', ['a; rm -rf /'])).toThrow('Invalid process name: a; rm -rf /');
    expect(runCommand('up', ['api'], 0)).toBe('rakit-run up --json --wait 0 api');
    expect(runCommand('status', [], 5)).toBe('rakit-run status --json');
  });

  it('busy follows job.state', async () => {
    const t = setup();
    await t.ready();
    expect(t.store.busy.get()).toBe(false);
    t.emit(status({ job: { id: '1', action: 'up', names: [], state: 'running', startedAt: 1 } }));
    expect(t.store.busy.get()).toBe(true);
    t.emit(status({ job: { id: '1', action: 'up', names: [], state: 'done', startedAt: 1 } }));
    expect(t.store.busy.get()).toBe(false);
  });

  it('sets preferredPort when the preview process becomes running', async () => {
    const t = setup();
    await t.ready();

    const procs = (state: 'starting' | 'running') => [
      { name: 'api', state: 'running' as const, port: 3000 },
      { name: 'web', state, port: 5173, preview: true },
    ];

    t.emit(status({ processes: procs('starting') }));
    expect(t.preferredPort.get()).toBeUndefined();

    t.emit(status({ processes: procs('running') }));
    expect(t.preferredPort.get()).toBe(5173);
  });

  it('falls back to the first web port without a preview flag', async () => {
    const t = setup();
    await t.ready();
    t.emit(
      status({
        processes: [
          { name: 'db', state: 'running', port: 5432 },
          { name: 'api', state: 'running', port: 3000 },
        ],
      }),
    );

    expect(t.preferredPort.get()).toBe(3000);
  });
});
