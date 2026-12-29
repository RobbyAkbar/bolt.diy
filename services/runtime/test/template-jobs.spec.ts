import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitStateError } from '../src/git-ops.js';
import { TemplateInitError, type TemplateInitRequest, type runTemplateInit } from '../src/template-init.js';
import { createTemplateJobs } from '../src/template-jobs.js';

const request = { slug: 't', sha: 'a'.repeat(40) } as TemplateInitRequest;
const provider = {} as Parameters<typeof runTemplateInit>[0];
let n = 0;

/** A `run` the test settles by hand. Every test takes its own sandbox id: gitLock's queue is module-wide. */
function setup() {
  let resolve!: (value: Awaited<ReturnType<typeof runTemplateInit>>) => void;
  let reject!: (error: unknown) => void;
  let step!: NonNullable<NonNullable<Parameters<typeof runTemplateInit>[3]>['onStep']>;
  const run = vi.fn<typeof runTemplateInit>((_p, _id, _r, options) => {
    step = options!.onStep!;

    return new Promise((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
  });
  const touch = vi.fn();
  const jobs = createTemplateJobs(run, touch);
  const id = `sb${++n}`;
  const start = async () => {
    const job = jobs.start(provider, id, request);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());

    return job;
  };
  const settled = () => vi.waitFor(() => expect(jobs.status(id)?.state).not.toBe('running'));

  return {
    jobs, run, touch, id, start, settled,
    resolve: (v: Parameters<typeof resolve>[0]) => resolve(v),
    reject: (e: unknown) => reject(e),
    step: (s: Parameters<typeof step>[0]) => step(s),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('template jobs', () => {
  it('answers running/check at once and shows each step, keeping the sandbox busy', async () => {
    const t = setup();

    expect(await t.start()).toEqual({ state: 'running', step: 'check' });
    expect(t.run).toHaveBeenCalledWith(provider, t.id, request, { onStep: expect.any(Function) });
    t.step('setup');
    expect(t.jobs.status(t.id)).toEqual({ state: 'running', step: 'setup' });
    expect(t.touch).toHaveBeenCalledWith(t.id);
    expect(t.jobs.status('other')).toBeNull();
    t.resolve({ head: 'h' });
    await t.settled();
  });

  it('resolving → done, with the sha that was applied', async () => {
    const t = setup();
    await t.start();
    t.resolve({ head: 'h', setupFailed: { command: 'c', tail: 't' } });
    await t.settled();

    expect(t.jobs.status(t.id)).toEqual({ state: 'done', head: 'h', sha: request.sha, setupFailed: { command: 'c', tail: 't' } });
  });

  it.each([
    [new TemplateInitError('not-empty', 'x'), { state: 'failed', code: 'not-empty', error: 'x' }],
    [new TemplateInitError('setup-failed', 'x', 'tail'), { state: 'failed', code: 'setup-failed', error: 'x', detail: 'tail' }],
    [new GitStateError('busy', 'Git sedang dipakai proses lain'), { state: 'failed', code: 'failed', error: 'Git sedang dipakai proses lain' }],
  ])('rejecting with %s → failed', async (error, job) => {
    const t = setup();
    await t.start();
    t.reject(error);
    await t.settled();

    expect(t.jobs.status(t.id)).toStrictEqual(job);
  });

  it('keeps the text of an unexpected error out of the job and the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup();
    await t.start();
    t.reject(new Error('Authorization: Bearer abc'));
    await t.settled();

    expect(t.jobs.status(t.id)).toEqual({ state: 'failed', code: 'failed', error: 'Penyiapan template gagal.' });
    expect(warn.mock.calls).toEqual([['[template] init failed: error']]);
  });

  it("drops the detail of a 'failed' init error, which holds the raw text", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = setup();
    await t.start();
    t.reject(new TemplateInitError('failed', 'Penyiapan template gagal.', 'Authorization: Bearer abc'));
    await t.settled();

    expect(t.jobs.status(t.id)).toStrictEqual({ state: 'failed', code: 'failed', error: 'Penyiapan template gagal.' });
    expect(warn.mock.calls).toEqual([['[template] init failed: failed']]);
  });

  it('runs once while running, and again after a failure', async () => {
    const t = setup();
    await t.start();
    t.step('fetch');
    expect(t.jobs.start(provider, t.id, request)).toEqual({ state: 'running', step: 'fetch' });
    expect(t.run).toHaveBeenCalledTimes(1);

    t.reject(new TemplateInitError('timeout', 'x'));
    await t.settled();
    expect(t.jobs.start(provider, t.id, request)).toEqual({ state: 'running', step: 'check' });
    await vi.waitFor(() => expect(t.run).toHaveBeenCalledTimes(2));
    t.resolve({ head: 'h' });
    await t.settled();
  });
});
