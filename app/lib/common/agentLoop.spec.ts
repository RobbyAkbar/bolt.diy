import { describe, expect, it } from 'vitest';
import {
  getAgentCompletionProblems,
  getAgentLoopInstructions,
  getAgentLoopProgress,
  isAgentPlan,
  isServerAgentTool,
  MAX_AGENT_STEPS,
  type AgentPlan,
} from './agentLoop';
import type { AnyMessage } from '~/lib/persistence/messageMigration';

describe('server agent tool execution', () => {
  it('keeps plan and completion results out of client approval and dispatch', () => {
    expect(isServerAgentTool('agent_plan')).toBe(true);
    expect(isServerAgentTool('agent_complete')).toBe(true);

    for (const name of ['project_run_command', 'project_patch_file', 'web_search', 'plugin_example', undefined]) {
      expect(isServerAgentTool(name)).toBe(false);
    }
  });
});

const plan: AgentPlan = {
  goal: 'Change the button',
  steps: ['Inspect', 'Patch', 'Run and check'],
  criteria: [{ id: 'button', description: 'The requested button is present and checks pass.' }],
  requiresPreview: true,
};

const user: AnyMessage = { role: 'user', content: 'Change the button' };

function result(name: string, output: Record<string, unknown>, id = name) {
  return { type: `tool-${name}`, toolCallId: id, state: 'output-available', output };
}

function response(...parts: Record<string, unknown>[]): AnyMessage {
  return { role: 'assistant', parts };
}

const planned = result('agent_plan', { plan });
const edited = result('project_patch_file', { patched: true, changed: true }, 'edit');

const run = result(
  'project_run_command',
  { processId: 'server', purpose: 'run', status: 'running', previewReady: true },
  'run',
);
const test = result(
  'project_run_command',
  { processId: 'check', purpose: 'test', status: 'exited', exitCode: 0, previewReady: true },
  'test',
);

const complete = result('agent_complete', { completed: true });
const verifiedMessages = [user, response(planned, edited, run, test)];

describe('agent build loop', () => {
  it('polls a running install and returns to verification after a successful retry', () => {
    const install = result('project_run_command', { purpose: 'install', status: 'running', processId: 'install-1' });

    const waiting = result(
      'project_run_command',
      {
        purpose: 'run',
        status: 'waiting-for-install',
        installProcessId: 'install-1',
      },
      'waiting',
    );

    const failing = result('project_get_process_output', { purpose: 'run', exitCode: 127, isError: true });

    const done = result('project_get_process_output', {
      purpose: 'install',
      processId: 'install-1',
      status: 'exited',
      exitCode: 0,
    });

    const messages = [user, response(planned, edited, install, waiting)];

    const polling = getAgentLoopProgress(messages, true);
    expect(getAgentLoopInstructions(polling)).toContain('processId "install-1"');
    expect(polling.evidence).not.toContain('waiting');

    const recovery = getAgentLoopProgress([...messages, response(done, failing)], true);
    expect(recovery.installingProcessId).toBeUndefined();
    expect(getAgentLoopInstructions(recovery)).toContain('Recover the failed command');

    const finished = getAgentLoopProgress([...messages, response(done, failing, run, test, complete)], true);
    expect(finished.needsCommandRepair).toBe(false);
    expect(finished.status).toBe('ready');
  });
  it('tells a Remote chat to run the app with project_run and run.json', () => {
    const notRun = getAgentLoopProgress([user, response(planned, edited)], true);
    const failing = result('project_get_process_output', { purpose: 'run', exitCode: 1, isError: true });
    const recovery = getAgentLoopProgress([user, response(planned, edited, failing)], true);

    expect(getAgentLoopInstructions(notRun)).toContain('project_run_command and purpose="run"');
    expect(getAgentLoopInstructions(recovery)).toContain('Retry the dev server or check with project_run_command');

    for (const progress of [notRun, recovery]) {
      const remote = getAgentLoopInstructions(progress, true).split('NEXT REQUIRED ACTION: ')[1].split('\n')[0];

      expect(remote).toContain('.rakit/run.json');
      expect(remote).toContain('project_run with action "up"');
      expect(remote).not.toContain('purpose="run"');
      expect(remote).not.toContain('dev server');
      expect(getAgentLoopInstructions(progress, true)).not.toContain('with purpose run');
    }
  });

  it('retains the failed creation path after an invalid attempt to patch it', () => {
    const path = 'src/PomodoroTimer.tsx';
    const failedWrite = result('project_write_file', { isError: true, retryCreatePath: path });
    const invalidPatch = { type: 'tool-project_patch_file', state: 'output-error' };
    const messages = [user, response(planned, failedWrite, invalidPatch)];

    const retry = getAgentLoopProgress(messages, true);
    expect(getAgentLoopInstructions(retry)).toContain(`Create "${path}" with project_write_file`);

    const saved = result('project_write_file', { path, written: true });
    const recovered = getAgentLoopProgress([...messages, response(saved)], true);
    expect(recovered.retryCreatePath).toBeUndefined();
    expect(recovered.needsRepair).toBe(false);
  });

  it('requires a recorded plan, real execution, passing verification and explicit completion', () => {
    const initial = getAgentLoopProgress([user, response({ type: 'text', text: 'I will build it.' })], true);
    expect(initial.status).toBe('pending');
    expect(getAgentCompletionProblems(initial)).toHaveLength(3);

    const verified = getAgentLoopProgress(verifiedMessages, true);
    expect(verified).toMatchObject({ status: 'pending', edited: true, ran: true, tested: true, previewReady: true });
    expect(getAgentCompletionProblems(verified)).toEqual([]);
    expect(getAgentLoopProgress([...verifiedMessages, response(complete)], true).status).toBe('ready');
  });

  it('does not treat a started check or an install as passing verification', () => {
    for (const output of [
      { processId: 'test', purpose: 'test', status: 'running' },
      { processId: 'install', purpose: 'install', status: 'exited', exitCode: 0 },
    ]) {
      const progress = getAgentLoopProgress(
        [user, response(planned, edited, run, result('project_run_command', output), complete)],
        true,
      );
      expect(progress.tested).toBe(false);
      expect(progress.status).toBe('pending');
    }
  });

  it('treats a failed project_run as a failed command and uses its previewReady', () => {
    const failed = result('project_run', { isError: true, error: 'api failed', previewReady: false });
    const ok = result('project_run', { previewReady: true });

    expect(getAgentLoopProgress([user, response(planned, edited, failed)], true).previewReady).toBe(false);
    expect(getAgentLoopProgress([user, response(planned, edited, failed, ok)], true).previewReady).toBe(true);
  });

  it('repairs failed checks and requires a fresh passing result after the repair', () => {
    const failed = result('project_run_command', {
      processId: 'bad',
      purpose: 'test',
      status: 'exited',
      exitCode: 1,
      isError: true,
    });

    const messages = [user, response(planned, edited, run, failed, edited)];
    expect(getAgentLoopProgress(messages, true).tested).toBe(false);
    expect(getAgentLoopProgress([...messages, response(test, complete)], true).status).toBe('ready');
  });

  it('invalidates passing verification and completion after any subsequent change', () => {
    const messages = [...verifiedMessages, response(complete, edited)];
    expect(getAgentLoopProgress(messages, true)).toMatchObject({ tested: false, status: 'pending' });
    expect(getAgentLoopProgress([...messages, response(test, complete)], true).status).toBe('ready');
  });

  it('rejects a check started before an edit even if it finishes afterward', () => {
    const started = result('project_run_command', { processId: 'check', purpose: 'test', status: 'running' });

    const polled = result('project_get_process_output', {
      processId: 'check',
      purpose: 'test',
      status: 'exited',
      exitCode: 0,
    });

    const progress = getAgentLoopProgress([user, response(planned, started, edited, run, polled, complete)], true);
    expect(progress.tested).toBe(false);
    expect(progress.status).toBe('pending');
  });

  it('requires a check after execution and does not complete after stopping the app', () => {
    const nonWebPlan = result('agent_plan', { plan: { ...plan, requiresPreview: false } });
    const earlyTest = { ...test, output: { ...test.output, previewReady: false } };

    const programRun = result('project_run_command', {
      processId: 'program',
      purpose: 'run',
      status: 'exited',
      exitCode: 0,
    });
    expect(
      getAgentLoopProgress([user, response(nonWebPlan, edited, earlyTest, programRun, complete)], true).tested,
    ).toBe(false);
    expect(
      getAgentLoopProgress([user, response(nonWebPlan, edited, programRun, earlyTest, complete)], true).status,
    ).toBe('ready');
    expect(
      getAgentLoopProgress(
        [
          ...verifiedMessages,
          response(complete, result('project_stop_process', { processId: 'server', stopped: true, purpose: 'run' })),
        ],
        true,
      ).status,
    ).toBe('pending');
  });

  it('invalidates a non-web program run after edits', () => {
    const progress = getAgentLoopProgress(
      [
        user,
        response(
          result('agent_plan', { plan: { ...plan, requiresPreview: false } }),
          result('project_run_command', { processId: 'script', purpose: 'run', status: 'exited', exitCode: 0 }),
          edited,
          { ...test, output: { ...test.output, previewReady: false } },
          complete,
        ),
      ],
      true,
    );
    expect(progress.ran).toBe(false);
    expect(progress.status).toBe('pending');
  });

  it('requires preview readiness for a web app and notices a stopped preview', () => {
    const progress = getAgentLoopProgress(
      [
        ...verifiedMessages,
        response(
          complete,
          result('project_get_process_output', {
            processId: 'server',
            purpose: 'run',
            previewReady: false,
            status: 'exited',
            exitCode: 1,
          }),
        ),
      ],
      true,
    );
    expect(progress.previewReady).toBe(false);
    expect(progress.status).toBe('pending');
    expect(getAgentCompletionProblems(progress)).toContain('Confirm a running preview.');
  });

  it('does not force unnecessary edits when a request is already satisfied', () => {
    const progress = getAgentLoopProgress(
      [
        user,
        response(
          planned,
          result('project_read_file', { content: 'requested button already present' }),
          run,
          test,
          complete,
        ),
      ],
      true,
    );
    expect(progress).toMatchObject({ edited: false, status: 'ready' });
  });

  it('no-op patches preserve verification while plan revisions invalidate completion', () => {
    expect(
      getAgentLoopProgress(
        [...verifiedMessages, response(result('project_patch_file', { patched: true, changed: false }), complete)],
        true,
      ).status,
    ).toBe('ready');
    expect(getAgentLoopProgress([...verifiedMessages, response(complete, planned)], true).status).toBe('pending');
  });

  it('excludes failed and unfinished command evidence', () => {
    const progress = getAgentLoopProgress(
      [
        user,
        response(
          result('project_run_command', { processId: 'pending', status: 'running' }, 'pending'),
          result('project_patch_file', { isError: true }, 'failed'),
          result('project_read_file', { content: 'source' }, 'read'),
        ),
      ],
      true,
    );
    expect(progress.evidence).toEqual(['read']);
  });

  it('isolates each follow-up from previous plans, changes and checks', () => {
    expect(
      getAgentLoopProgress(
        [...verifiedMessages, response(complete), { role: 'user', content: 'Move the microphone' }],
        true,
      ),
    ).toMatchObject({ status: 'pending', plan: undefined, tested: false, edited: false, steps: 0, evidence: [] });
  });

  it('keeps informational requests and disabled agent mode outside the build loop', () => {
    expect(getAgentLoopProgress([{ role: 'user', content: 'Explain this component' }], true).status).toBe('inactive');
    expect(getAgentLoopProgress([user], false).status).toBe('inactive');
  });

  it('bounds the task across browser continuation requests and respects denial', () => {
    const messages = [
      user,
      ...Array.from({ length: MAX_AGENT_STEPS }, () =>
        response({ type: 'step-start' }, result('project_read_file', { content: 'source' })),
      ),
    ];
    expect(getAgentLoopProgress(messages, true).status).toBe('limited');

    const denied = getAgentLoopProgress(
      [user, response({ type: 'tool-project_run_command', toolCallId: 'denied', state: 'output-denied' })],
      true,
    );
    expect(denied.status).toBe('blocked');
    expect(getAgentLoopInstructions(denied)).toContain('without claiming success');
  });

  it('asks for the whole planned change before the first run, and for every reported error before a rerun', () => {
    const next = (...parts: Record<string, unknown>[]) =>
      getAgentLoopInstructions(getAgentLoopProgress([user, response(planned, ...parts)], true), true)
        .split('NEXT REQUIRED ACTION: ')[1]
        .split('\n')[0];

    const afterEdit = next(edited);
    expect(afterEdit).toContain('Finish every planned edit first');
    expect(afterEdit).toContain('database migration');
    expect(afterEdit.indexOf('Finish every planned edit first')).toBeLessThan(afterEdit.indexOf('project_run'));

    const afterFailedRun = next(edited, result('project_run', { isError: true, previewReady: false }));
    expect(afterFailedRun).toContain('logTail');
    expect(afterFailedRun).toContain('Fix every reported error');
  });

  it('does not ask for a repair after a search without matches, but does after a failed search', () => {
    const search = (output: Record<string, unknown>) =>
      getAgentLoopProgress([user, response(planned, result('project_search_content', output))], true).needsRepair;

    expect(search({ matches: [], exitCode: 1 })).toBe(false);
    expect(search({ exitCode: 2 })).toBe(true);
    expect(search({ isError: true, exitCode: 1 })).toBe(true);
  });

  it('does not spend task steps on waiting for a running command, up to a separate limit', () => {
    const poll = (output: Record<string, unknown>) =>
      response({ type: 'step-start' }, result('project_get_process_output', { processId: 'p', ...output }));

    const waiting = poll({ purpose: 'other', status: 'running' });
    const working = response({ type: 'step-start' }, result('project_read_file', { content: 'source' }));

    expect(getAgentLoopProgress([user, working, waiting, waiting], true).steps).toBe(1);
    expect(getAgentLoopProgress([user, poll({ purpose: 'other', status: 'exited', exitCode: 0 })], true).steps).toBe(1);
    expect(getAgentLoopProgress([user, poll({ purpose: 'run', status: 'running' })], true).steps).toBe(1);

    const polls = (length: number) => getAgentLoopProgress([user, ...Array.from({ length }, () => waiting)], true);
    expect(polls(MAX_AGENT_STEPS - 1).status).toBe('pending');
    expect(polls(MAX_AGENT_STEPS).status).toBe('limited');
  });

  it('counts mixed steps inside one message', () => {
    const progress = getAgentLoopProgress(
      [
        user,
        response(
          { type: 'step-start' },
          result('project_read_file', { content: 'source' }),
          { type: 'step-start' },
          result('project_get_process_output', { processId: 'p', purpose: 'test', status: 'running' }),
          { type: 'step-start' },
          { type: 'text', text: 'Next.' },
        ),
      ],
      true,
    );
    expect(progress.steps).toBe(2);
  });

  it('allows 64 steps and tells the user how to continue at the limit', () => {
    const steps = (length: number) =>
      getAgentLoopProgress(
        [
          user,
          ...Array.from({ length }, () =>
            response({ type: 'step-start' }, result('project_read_file', { content: 'source' })),
          ),
        ],
        true,
      );

    expect(steps(63).status).toBe('pending');
    expect(steps(64).status).toBe('limited');
    expect(getAgentLoopInstructions(steps(64))).toContain('a new message continues the work');
  });

  it('rejects completion while project operations are still pending', () => {
    const progress = getAgentLoopProgress(
      [
        ...verifiedMessages,
        response({ type: 'tool-project_patch_file', toolCallId: 'pending', state: 'input-available' }, complete),
      ],
      true,
    );
    expect(progress.status).toBe('pending');
    expect(getAgentCompletionProblems(progress)).toContain('Wait for pending project tool results before completing.');
  });
});

describe('a plan with nothing to run', () => {
  const quiet = result('agent_plan', { plan: { ...plan, requiresPreview: false, nothingToRun: true } });

  it('completes after the edit without a run or a check, and is told so', () => {
    const working = getAgentLoopProgress([user, response(quiet, edited)], true);

    expect(working.status).toBe('pending');
    expect(getAgentCompletionProblems(working)).toEqual([]);

    const next = getAgentLoopInstructions(working, true);
    expect(next).toContain('NEXT REQUIRED ACTION: Call agent_complete alone');
    expect(next).not.toContain('Finish every planned edit first');
    expect(next).not.toContain('Run the app/program');
    expect(next).toContain('nothing to run');

    expect(getAgentLoopProgress([user, response(quiet, edited, complete)], true).status).toBe('ready');
  });

  it('still repairs a failed project action before completing', () => {
    const failedWrite = result('project_write_file', { isError: true }, 'bad');
    const progress = getAgentLoopProgress([user, response(quiet, edited, failedWrite, complete)], true);

    expect(progress.needsRepair).toBe(true);
    expect(progress.status).toBe('pending');
    expect(getAgentCompletionProblems(progress)).toEqual([
      'Repair the latest failed project tool action before completing.',
    ]);

    const repaired = result('project_write_file', { written: true }, 'good');
    expect(getAgentLoopProgress([user, response(quiet, edited, failedWrite, repaired, complete)], true).status).toBe(
      'ready',
    );
  });

  it('lets a failed read, an empty search or a failed command pass without asking for a run', () => {
    const missing = result('project_read_file', { isError: true }, 'missing');
    const noMatches = result('project_search_content', { exitCode: 1 }, 'search');

    const noTool = result(
      'project_run_command',
      { processId: 'lint', purpose: 'test', status: 'exited', exitCode: 127 },
      'lint',
    );

    for (const failure of [missing, noMatches, noTool]) {
      const progress = getAgentLoopProgress([user, response(quiet, edited, failure)], true);
      const next = getAgentLoopInstructions(progress, true);

      expect(getAgentCompletionProblems(progress)).toEqual([]);
      expect(next).toContain('NEXT REQUIRED ACTION: Call agent_complete alone');
      expect(next).not.toContain('start the app with project_run');
      expect(getAgentLoopProgress([user, response(quiet, edited, failure, complete)], true).status).toBe('ready');
    }
  });

  it('falls back to the full gate once a check has failed', () => {
    const failedTest = result(
      'project_run_command',
      { processId: 'check-1', purpose: 'test', status: 'exited', exitCode: 1, isError: true },
      'failed-test',
    );

    const again = result('project_patch_file', { patched: true, changed: true }, 'edit-2');
    const flagLater = [user, response(planned, edited, failedTest, again, quiet)];

    for (const messages of [[user, response(quiet, edited, failedTest)], flagLater]) {
      const progress = getAgentLoopProgress(messages, true);

      expect(progress.nothingToRun).toBe(false);
      expect(getAgentCompletionProblems(progress)).toContain(
        'Run the app or requested program and inspect the result.',
      );
      expect(getAgentLoopProgress([...messages, response(complete)], true).status).toBe('pending');
    }

    const verified = [user, response(quiet, edited, failedTest, again, run, { ...test, toolCallId: 'test-2' })];
    expect(getAgentCompletionProblems(getAgentLoopProgress(verified, true))).toEqual([]);
    expect(getAgentLoopProgress([...verified, response(complete)], true).status).toBe('ready');
  });

  it('follows the latest plan, and goes back to pending after a later edit', () => {
    const dropped = getAgentLoopProgress([user, response(quiet, edited, planned)], true);
    expect(dropped.nothingToRun).toBe(false);
    expect(getAgentCompletionProblems(dropped)).not.toEqual([]);

    const adopted = getAgentLoopProgress([user, response(planned, edited, quiet)], true);
    expect(getAgentCompletionProblems(adopted)).toEqual([]);

    const later = result('project_patch_file', { patched: true, changed: true }, 'edit-3');
    expect(getAgentLoopProgress([user, response(quiet, edited, complete, later)], true).status).toBe('pending');
  });

  it('says in the final summary that nothing was run', () => {
    const done = getAgentLoopProgress([user, response(quiet, edited, complete)], true);

    expect(getAgentLoopInstructions(done, true)).toContain('if none did, say plainly that nothing was run or checked');
    expect(getAgentLoopInstructions(getAgentLoopProgress([...verifiedMessages, response(complete)], true))).toContain(
      'passing checks',
    );
  });

  it('does not ask for an invented check', () => {
    const working = getAgentLoopProgress([user, response(quiet, edited)], true);

    expect(getAgentLoopInstructions(working, true)).not.toContain('smoke check');
    expect(getAgentLoopInstructions(getAgentLoopProgress([user, response(planned, edited)], true), true)).toContain(
      'smoke check',
    );
  });

  it('counts a retry that changed nothing as the repair of a failed edit', () => {
    const failedPatch = result('project_patch_file', { isError: true }, 'bad-patch');
    const sameContent = result('project_write_file', { written: true, changed: false }, 'same');
    const messages = [user, response(quiet, edited, failedPatch, sameContent)];

    expect(getAgentCompletionProblems(getAgentLoopProgress(messages, true))).toEqual([]);
    expect(getAgentLoopProgress([...messages, response(complete)], true).status).toBe('ready');
  });

  it('is ignored when the plan requires a preview', () => {
    const both = result('agent_plan', { plan: { ...plan, requiresPreview: true, nothingToRun: true } });
    const progress = getAgentLoopProgress([user, response(both, edited, complete)], true);

    expect(progress.status).toBe('pending');
    expect(getAgentCompletionProblems(progress)).toContain('Run the app or requested program and inspect the result.');
  });

  it('is a boolean when present', () => {
    expect(isAgentPlan({ ...plan, nothingToRun: true })).toBe(true);
    expect(isAgentPlan(plan)).toBe(true);
    expect(isAgentPlan({ ...plan, nothingToRun: 'yes' })).toBe(false);
  });
});
