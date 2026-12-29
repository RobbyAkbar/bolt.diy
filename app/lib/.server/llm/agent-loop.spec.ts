import { generateText, isStepCount, simulateReadableStream, streamText, toUIMessageStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { createAgentLoopTools } from './agent-loop';
import { repairBuildToolCall } from './project-tool-input';
import { toSafeStreamErrorMessage } from '~/lib/.server/api/errors';
import type { AgentPlan } from '~/lib/common/agentLoop';
import { getAgentLoopProgress } from '~/lib/common/agentLoop';
import type { Requirements } from '~/lib/common/requirements';
import type { AnyMessage } from '~/lib/persistence/messageMigration';

const plan: AgentPlan = {
  goal: 'Change the button',
  steps: ['Read', 'Patch', 'Run and verify'],
  criteria: [{ id: 'button', description: 'The requested button is present and checks pass.' }],
  requiresPreview: true,
};

const user: AnyMessage = { role: 'user', content: 'Change the button' };

const part = (name: string, output: Record<string, unknown>, id = name) => ({
  type: `tool-${name}`,
  toolCallId: id,
  state: 'output-available',
  output,
});
const verified: AnyMessage[] = [
  user,
  {
    role: 'assistant',
    parts: [
      part('agent_plan', { plan }),
      part('project_patch_file', { patched: true }, 'edit'),
      part(
        'project_run_command',
        { processId: 'server', purpose: 'run', status: 'running', previewReady: true },
        'run',
      ),
      part(
        'project_run_command',
        { processId: 'check', purpose: 'test', status: 'exited', exitCode: 0, previewReady: true },
        'check',
      ),
    ],
  },
];
const completion = {
  outcome: 'complete' as const,
  summary: 'Button updated and checks pass.',
  criteria: [{ id: 'button' }],
};

const executeOptions = { toolCallId: 'complete', messages: [], context: {} };

describe('agent plan and completion tools', () => {
  it('keeps nothingToRun only when no preview is required', async () => {
    const quiet = { ...plan, requiresPreview: false, nothingToRun: true };

    expect(
      await createAgentLoopTools([user], true, false).tools.agent_plan.execute!(quiet, executeOptions),
    ).toMatchObject({ plan: { nothingToRun: true, requiresPreview: false } });

    const starter = await createAgentLoopTools([user], true, true).tools.agent_plan.execute!(quiet, executeOptions);
    expect(starter).toMatchObject({ plan: { requiresPreview: true } });
    expect(starter).not.toHaveProperty('plan.nothingToRun');

    expect(
      await createAgentLoopTools([user], true, false).tools.agent_plan.execute!(
        { ...quiet, requiresPreview: true },
        executeOptions,
      ),
    ).not.toHaveProperty('plan.nothingToRun');
  });

  it('steers a nothing-to-run plan on the remote runtime to completion, not to project_run', () => {
    const messages: AnyMessage[] = [
      user,
      {
        role: 'assistant',
        parts: [
          part('agent_plan', { plan: { ...plan, requiresPreview: false, nothingToRun: true } }),
          part('project_patch_file', { patched: true }, 'edit'),
          part('project_search_content', { exitCode: 1 }, 'search'),
        ],
      },
    ];
    const step = createAgentLoopTools(messages, true, false, ['project_run', 'project_patch_file']).prepareStep({
      steps: [],
      initialInstructions: 'base',
    });

    expect(step.toolChoice).toBe('required');
    expect(step.instructions).toContain('NEXT REQUIRED ACTION: Call agent_complete alone');
    expect(step.instructions).not.toContain('Finish every planned edit first');
    expect(step.instructions).not.toContain('start the app with project_run');
  });

  it('accepts completion after an edit alone when the plan has nothing to run', async () => {
    const messages: AnyMessage[] = [
      user,
      {
        role: 'assistant',
        parts: [
          part('agent_plan', { plan: { ...plan, requiresPreview: false, nothingToRun: true } }),
          part('project_patch_file', { patched: true }, 'edit'),
        ],
      },
    ];

    expect(
      await createAgentLoopTools(messages, true, false).tools.agent_complete.execute!(completion, executeOptions),
    ).toMatchObject({ completed: true });
  });

  it('requires the plan tool first and enforces preview criteria for starter builds', async () => {
    const loop = createAgentLoopTools([user], true, true);
    expect(loop.prepareStep({ steps: [] })).toEqual({
      toolChoice: { type: 'tool', toolName: 'agent_plan' },
      activeTools: ['agent_plan'],
    });
    expect(await loop.tools.agent_plan.execute!({ ...plan, requiresPreview: false }, executeOptions)).toMatchObject({
      plan: { requiresPreview: true },
    });
  });

  it.each([
    {
      description: 'assigns stable IDs to plain-text criteria',
      criteria: ['Button is visible', 'Checks pass'],
      valid: true,
    },
    { description: 'rejects a blank criterion', criteria: ['Button is visible', '   '], valid: false },
  ])('$description in a streamed plan call', async ({ criteria, valid }) => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call' as const,
              toolCallId: 'plan',
              toolName: 'agent_plan',
              input: JSON.stringify({ ...plan, criteria, requiresPreview: false }),
            },
            {
              type: 'finish' as const,
              finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, reasoning: 0, text: 1 },
              },
            },
          ],
        }),
      }),
    });

    const loop = createAgentLoopTools([user], true, true);

    const result = await streamText({
      model,
      prompt: 'Change the button.',
      tools: loop.tools,
      prepareStep: loop.prepareStep,
      repairToolCall: repairBuildToolCall,
      streamRetries: 0,
      stopWhen: isStepCount(1),
    });

    const chunks = await Array.fromAsync(
      toUIMessageStream({ stream: result.stream, onError: toSafeStreamErrorMessage }),
    );
    expect(model.doStreamCalls).toHaveLength(1);

    if (valid) {
      expect(chunks).toContainEqual(
        expect.objectContaining({
          type: 'tool-output-available',
          toolCallId: 'plan',
          output: {
            plan: {
              ...plan,
              criteria: [
                { id: 'criterion-1', description: 'Button is visible' },
                { id: 'criterion-2', description: 'Checks pass' },
              ],
            },
          },
        }),
      );
      expect(chunks.some((chunk) => chunk.type === 'tool-input-error')).toBe(false);
    } else {
      expect(chunks).toContainEqual(
        expect.objectContaining({
          type: 'tool-input-error',
          toolCallId: 'plan',
          errorText: expect.stringContaining('a unique id and a description'),
        }),
      );
      expect(chunks.some((chunk) => chunk.type === 'tool-output-available')).toBe(false);
    }
  });

  it('allows commands once a plan exists, before any file edit', () => {
    const loop = createAgentLoopTools(
      [user, { role: 'assistant', parts: [part('agent_plan', { plan })] }],
      true,
      true,
      ['project_read_file', 'project_run_command'],
    );
    expect(loop.prepareStep({ steps: [] }).activeTools).toEqual([
      'project_read_file',
      'project_run_command',
      'agent_plan',
      'agent_complete',
    ]);
  });

  it('enables edits and commands only after the plan is recorded, even after browser inspection', async () => {
    const loop = createAgentLoopTools(
      [
        user,
        {
          role: 'assistant',
          parts: [
            part('project_list_paths', { paths: ['src/App.tsx'] }),
            part('project_read_file', { path: 'src/App.tsx', content: '<button>Save</button>' }),
          ],
        },
      ],
      true,
      true,
      ['project_list_paths', 'project_read_file', 'project_write_file', 'project_run_command'],
    );

    const inspection = loop.prepareStep({ steps: [], initialInstructions: 'Base project instructions.' });
    expect(inspection.toolChoice).toBe('required');
    expect(inspection.activeTools).toEqual(['project_list_paths', 'project_read_file', 'agent_plan']);
    expect(inspection.instructions).toContain('completion criteria grounded in the existing project');

    const output = await loop.tools.agent_plan.execute!(plan, executeOptions);

    const editing = loop.prepareStep({
      steps: [
        {
          toolCalls: [{ toolName: 'agent_plan', toolCallId: 'plan', input: plan }],
          toolResults: [{ toolCallId: 'plan', output }],
        },
      ],
    });
    expect(editing.activeTools).toContain('project_write_file');
    expect(editing.activeTools).toContain('agent_complete');
    expect(editing.activeTools).toContain('project_run_command');
  });

  describe('inspection before a plan exists', () => {
    const taskTools = ['project_list_paths', 'project_read_file', 'project_write_file', 'project_replace_lines'];

    const read = (id: string, path = 'notes.txt', output: Record<string, unknown> = { path, content: 'one' }) => ({
      type: 'tool-project_read_file',
      toolCallId: id,
      state: 'output-available',
      input: { path },
      output,
    });

    // In Ask For All every approval starts a new request, so the stored messages are all prepareStep has.
    const afterReads = (...parts: Array<ReturnType<typeof read>>) =>
      createAgentLoopTools(
        [user, ...parts.map((call) => ({ role: 'assistant', parts: [{ type: 'step-start' }, call] }) as AnyMessage)],
        true,
        false,
        taskTools,
      ).prepareStep({ steps: [], initialInstructions: 'Base.' });

    it('says that planning unlocks the editing tools while inspection is still open', () => {
      const next = afterReads(read('r1'));
      expect(next.toolChoice).toBe('required');
      expect(next.activeTools).toEqual(['project_list_paths', 'project_read_file', 'agent_plan']);
      expect(next.instructions).toContain('become available only after agent_plan');
    });

    it('forces agent_plan once the same inspection call has already returned twice', () => {
      const next = afterReads(read('r1'), read('r2'));
      expect(next.toolChoice).toEqual({ type: 'tool', toolName: 'agent_plan' });
      expect(next.activeTools).toEqual(['agent_plan']);
      expect(next.instructions).toContain('Call agent_plan now');
    });

    it('forces agent_plan when a read of a missing file is repeated', () => {
      const missing = (id: string) => read(id, 'notes.txt', { isError: true, error: 'File not found' });
      expect(afterReads(missing('r1'), missing('r2')).toolChoice).toEqual({ type: 'tool', toolName: 'agent_plan' });
    });

    it('forces agent_plan when the repeat happens inside one request', () => {
      const step = (toolCallId: string) => ({
        toolCalls: [{ toolName: 'project_read_file', toolCallId, input: { path: 'notes.txt' } }],
        toolResults: [{ toolCallId, output: { path: 'notes.txt', content: 'one' } }],
      });

      const loop = createAgentLoopTools([user], true, false, taskTools);
      expect(loop.prepareStep({ steps: [step('r1')] }).toolChoice).toBe('required');
      expect(loop.prepareStep({ steps: [step('r1'), step('r2')] }).toolChoice).toEqual({
        type: 'tool',
        toolName: 'agent_plan',
      });
    });

    it('forces agent_plan after eight different inspection calls', () => {
      const reads = Array.from({ length: 8 }, (_, index) => read(`r${index}`, `src/file-${index}.ts`));
      expect(afterReads(...reads.slice(0, 7)).toolChoice).toBe('required');
      expect(afterReads(...reads).toolChoice).toEqual({ type: 'tool', toolName: 'agent_plan' });
    });

    it('stops instead of looping when the user rejects an inspection call, and keeps it out of the evidence', async () => {
      const rejected = read('r1', 'notes.txt', { isError: true, denied: true, error: 'Tool execution was rejected.' });
      const loop = createAgentLoopTools([user, { role: 'assistant', parts: [rejected] }], true, false, taskTools);
      const next = loop.prepareStep({ steps: [], initialInstructions: 'Base.' });
      expect(next.toolChoice).toBe('none');
      expect(next.activeTools).toBeUndefined();
      expect(next.instructions).toContain('denied operation');
      expect(await loop.tools.agent_complete.execute!(completion, executeOptions)).toMatchObject({
        completed: false,
        availableEvidence: [],
      });
    });
  });

  it('gives Remote run guidance when project_run is a task tool', () => {
    const planned: AnyMessage[] = [
      user,
      {
        role: 'assistant',
        parts: [part('agent_plan', { plan }), part('project_patch_file', { patched: true }, 'edit')],
      },
    ];
    const step = (names: string[]) =>
      createAgentLoopTools(planned, true, true, names).prepareStep({ steps: [], initialInstructions: 'Base.' })
        .instructions as string;

    expect(step(['project_run_command', 'project_run'])).toContain('project_run with action "up"');
    expect(step(['project_run_command'])).toContain('project_run_command and purpose="run"');
  });

  it('keeps commands available after exit 127 and later unrelated edit errors', () => {
    const loop = createAgentLoopTools(
      [
        user,
        {
          role: 'assistant',
          parts: [
            part('agent_plan', { plan }),
            part('project_replace_lines', { patched: true }),
            part('project_get_process_output', {
              command: 'npm run dev',
              purpose: 'run',
              exitCode: 127,
              isError: true,
            }),
            { type: 'tool-project_replace_lines', state: 'output-error' },
          ],
        },
      ],
      true,
      true,
      ['project_read_file', 'project_run_command', 'project_get_process_output'],
    );

    const next = loop.prepareStep({ steps: [], initialInstructions: 'Base instructions.' });
    expect(next.activeTools).toContain('project_run_command');
    expect(next.activeTools).toContain('project_get_process_output');
    expect(next.instructions).toContain('Recover the failed command');
  });

  it('rejects completion without actual run and test evidence', async () => {
    const loop = createAgentLoopTools(
      [
        user,
        {
          role: 'assistant',
          parts: [part('agent_plan', { plan }), part('project_patch_file', { patched: true }, 'edit')],
        },
      ],
      true,
      true,
    );
    expect(await loop.tools.agent_complete.execute!(completion, executeOptions)).toMatchObject({
      isError: true,
      completed: false,
      error: expect.stringContaining('purpose test'),
    });
  });

  it('requires every planned criterion and attaches successful tool-call evidence automatically', async () => {
    const loop = createAgentLoopTools(verified, true, true);

    for (const criteria of [[], [{ id: 'invented' }], [{ id: 'button' }, { id: 'button' }]]) {
      expect(await loop.tools.agent_complete.execute!({ ...completion, criteria }, executeOptions)).toMatchObject({
        isError: true,
        completed: false,
        error: expect.stringContaining('criterion'),
        availableEvidence: expect.arrayContaining(['edit', 'run', 'check']),
        plannedCriteria: ['button'],
      });
    }

    const completed = await loop.tools.agent_complete.execute!(
      {
        ...completion,
        criteria: [{ id: 'button', evidence: ['server-123', 'npm run build'] }],
      },
      executeOptions,
    );

    expect(completed).toMatchObject({
      completed: true,
      criteria: [{ id: 'button', evidence: ['edit', 'run', 'check'] }],
    });
  });

  it('supports a concrete blocked outcome without claiming success', async () => {
    const loop = createAgentLoopTools([user], true, true);

    const output = await loop.tools.agent_complete.execute!(
      { outcome: 'blocked', summary: 'Dependency registry is unavailable.', criteria: [] },
      executeOptions,
    );
    expect(output).toMatchObject({ completed: false, blocked: true });
    expect(
      loop.prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'agent_complete', toolCallId: 'complete', input: {} }],
            toolResults: [{ toolCallId: 'complete', output }],
          },
        ],
      }),
    ).toEqual({ toolChoice: 'none' });
  });

  it('sees a server-executed plan in the next SDK step of the same request', async () => {
    const loop = createAgentLoopTools([user], true, true);
    const output = await loop.tools.agent_plan.execute!(plan, executeOptions);
    expect(
      loop.prepareStep({
        steps: [
          {
            toolCalls: [{ toolName: 'agent_plan', toolCallId: 'plan', input: plan }],
            toolResults: [{ toolCallId: 'plan', output }],
          },
        ],
      }),
    ).toEqual({ toolChoice: 'required' });
  });

  it('allows a final answer after successful completion within the real SDK loop', async () => {
    let call = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const completing = call++ === 0;
        return {
          content: completing
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'complete',
                  toolName: 'agent_complete',
                  input: JSON.stringify(completion),
                },
              ]
            : [{ type: 'text' as const, text: 'Updated the button. Checks passed.' }],
          finishReason: {
            unified: completing ? ('tool-calls' as const) : ('stop' as const),
            raw: completing ? 'tool_calls' : 'stop',
          },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, reasoning: 0, text: 1 },
          },
          warnings: [],
        };
      },
    });

    const loop = createAgentLoopTools(verified, true, true);

    const result = await generateText({
      model,
      prompt: 'Finish the verified change.',
      system: 'Base project instructions.',
      tools: loop.tools,
      prepareStep: loop.prepareStep,
      stopWhen: isStepCount(4),
    });
    expect(result.text).toBe('Updated the button. Checks passed.');
    expect(model.doGenerateCalls.map((call) => call.toolChoice)).toEqual([{ type: 'required' }, { type: 'none' }]);
    expect(result.steps[0].toolResults[0].output).toMatchObject({ completed: true });
    expect(result.steps).toHaveLength(2);
    expect(model.doGenerateCalls[1].prompt[0]).toMatchObject({
      role: 'system',
      content: expect.stringContaining('completion gate accepted'),
    });
    expect(model.doGenerateCalls[1].prompt[0]).toMatchObject({
      content: expect.stringContaining('Base project instructions.'),
    });
  });
});

const item = (id: string, status: Requirements['items'][number]['status']): Requirements['items'][number] => ({
  id,
  title: `Item ${id}`,
  story: 'As a user I want it.',
  acceptance: ['It works'],
  priority: 'wajib',
  status,
  origin: 'wawancara',
});
const doc = (...items: Requirements['items']): Requirements => ({
  version: 1,
  summary: 'Summary',
  users: [],
  items,
  data: [],
  screens: [],
  outOfScope: [],
  openQuestions: [],
});

const requirements = doc(item('K-1', 'disepakati'), item('K-2', 'usulan'), item('K-3', 'dibangun'));

describe('agent plans that reference requirements', () => {
  const plan$ = (loop: ReturnType<typeof createAgentLoopTools>, input: Record<string, unknown>) =>
    loop.tools.agent_plan.execute!({ ...plan, ...input } as never, executeOptions) as unknown as Promise<
      Record<string, unknown>
    >;

  it('rejects a plan without requirements and names the agreed ids', async () => {
    const loop = createAgentLoopTools([user], true, true, undefined, requirements);
    const result = await plan$(loop, {});
    expect(result).toMatchObject({ isError: true, error: expect.stringContaining('K-1') });
    expect(result.plan).toBeUndefined();
  });

  it('rejects ids that are proposed or unknown', async () => {
    const loop = createAgentLoopTools([user], true, true, undefined, requirements);
    expect(await plan$(loop, { requirements: ['K-2'] })).toMatchObject({
      isError: true,
      error: 'Requirement K-2 is not agreed or does not exist.',
    });
    expect(await plan$(loop, { requirements: ['K-1', 'K-9'] })).toMatchObject({
      isError: true,
      error: 'Requirement K-9 is not agreed or does not exist.',
    });
  });

  it('records a plan that references agreed or built items', async () => {
    const loop = createAgentLoopTools([user], true, true, undefined, requirements);
    expect(await plan$(loop, { requirements: ['K-1'] })).toMatchObject({ plan: { requirements: ['K-1'] } });
    expect(await plan$(loop, { requirements: ['K-3'] })).toMatchObject({ plan: { requirements: ['K-3'] } });
  });

  it('keeps the old behaviour without a document or without agreed items', async () => {
    for (const reqs of [undefined, doc(item('K-2', 'usulan'), item('K-3', 'dibangun'))]) {
      const loop = createAgentLoopTools([user], true, true, undefined, reqs);
      expect(await plan$(loop, {})).toMatchObject({ plan: { goal: plan.goal } });
    }
  });

  it('still needs a plan after a rejection', async () => {
    const loop = createAgentLoopTools([user], true, true, undefined, requirements);
    const output = await plan$(loop, {});
    const messages: AnyMessage[] = [user, { role: 'assistant', parts: [part('agent_plan', output)] }];
    const progress = getAgentLoopProgress(messages, true);
    expect(progress.plan).toBeUndefined();
    expect(progress.status).toBe('pending');
  });

  it('agent_complete reports the planned requirements', async () => {
    const planned: AgentPlan = { ...plan, requirements: ['K-1'] };

    const messages: AnyMessage[] = [
      user,
      {
        role: 'assistant',
        parts: [part('agent_plan', { plan: planned }), ...(verified[1] as { parts: never[] }).parts.slice(1)],
      },
    ];

    const loop = createAgentLoopTools(messages, true, true, undefined, requirements);
    expect(await loop.tools.agent_complete.execute!(completion, executeOptions)).toMatchObject({
      completed: true,
      requirements: ['K-1'],
    });

    const bare = createAgentLoopTools(verified, true, true);
    expect(await bare.tools.agent_complete.execute!(completion, executeOptions)).toMatchObject({
      completed: true,
      requirements: [],
    });
  });
});
