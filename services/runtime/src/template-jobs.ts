import { GitStateError, gitLock } from './git-ops.js';
import type { SandboxProvider } from './provider.js';
import {
  TemplateInitError, type TemplateFailCode, type TemplateInitRequest, type TemplateStep, type runTemplateInit,
} from './template-init.js';

export type TemplateJob =
  | { state: 'running'; step: TemplateStep }
  | { state: 'done'; head: string; sha: string; setupFailed?: { command: string; tail: string } }
  | { state: 'failed'; code: TemplateFailCode; error: string; detail?: string };

function failure(error: unknown): TemplateJob {
  if (error instanceof TemplateInitError) {
    const { code, message } = error;

    // `failed` wraps any unexpected error, so its detail is that error's raw text.
    const detail = code === 'failed' ? undefined : error.detail;

    if (code === 'failed') {
      console.warn('[template] init failed: failed');
    }

    return { state: 'failed', code, error: message, ...(detail === undefined ? {} : { detail }) };
  }

  if (error instanceof GitStateError && error.code === 'busy') {
    return { state: 'failed', code: 'failed', error: 'Git sedang dipakai proses lain' };
  }

  // The code only: the raw text of an unexpected error may carry the auth header.
  console.warn(`[template] init failed: ${(error as { code?: unknown } | null)?.code ?? 'error'}`);

  return { state: 'failed', code: 'failed', error: 'Penyiapan template gagal.' };
}

/** One template init per sandbox, run in the background: it can take minutes, so the app polls `status`. */
export function createTemplateJobs(run: typeof runTemplateInit, touch: (id: string) => void) {
  // shortcut: in memory, a finished job stays until the next start for its id; a restart forgets all of them.
  const jobs = new Map<string, TemplateJob>();

  return {
    /** A job already running for `id` is returned as is and `request` is ignored. */
    start(provider: Pick<SandboxProvider, 'exec' | 'helper'>, id: string, request: TemplateInitRequest): TemplateJob {
      const current = jobs.get(id);

      if (current?.state === 'running') {
        return current;
      }

      const job: TemplateJob = { state: 'running', step: 'check' };
      const onStep = (step: TemplateStep) => {
        jobs.set(id, { state: 'running', step });

        // The sandbox must not idle-stop mid-job.
        touch(id);
      };

      jobs.set(id, job);
      void gitLock(id, () => run(provider, id, request, { onStep }), 60_000).then(
        (result) => jobs.set(id, { state: 'done', sha: request.sha, ...result }),
        (error) => jobs.set(id, failure(error)),
      );

      return job;
    },
    status: (id: string): TemplateJob | null => jobs.get(id) ?? null,
  };
}
