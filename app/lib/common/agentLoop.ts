import {
  getMessageParts,
  getMessageText,
  getToolCallId,
  getToolInput,
  getToolName,
  getToolOutput,
  getToolState,
  type AnyMessage,
} from '~/lib/persistence/messageMigration';

export const MAX_AGENT_STEPS = 64;

/** Before a plan exists the model may only inspect; past this many different calls it must plan. */
const MAX_INSPECTIONS_BEFORE_PLAN = 8;

/** These tools execute on the server and must never receive a client approval result. */
export function isServerAgentTool(name: string | undefined): boolean {
  return name === 'agent_plan' || name === 'agent_complete';
}

export interface AgentPlan {
  goal: string;
  steps: string[];
  criteria: Array<{ id: string; description: string }>;
  requiresPreview: boolean;

  /** The task changes nothing that can be executed or checked here, so the gate asks for no run and no check. */
  nothingToRun?: boolean;
  requirements?: string[];
}

export function isAgentPlan(value: unknown): value is AgentPlan {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const plan = value as Partial<AgentPlan>;

  return (
    typeof plan.goal === 'string' &&
    Array.isArray(plan.steps) &&
    plan.steps.every((step) => typeof step === 'string') &&
    Array.isArray(plan.criteria) &&
    plan.criteria.length > 0 &&
    plan.criteria.every(
      (criterion) => typeof criterion?.id === 'string' && typeof criterion.description === 'string',
    ) &&
    typeof plan.requiresPreview === 'boolean' &&
    (plan.nothingToRun === undefined || typeof plan.nothingToRun === 'boolean') &&
    (plan.requirements === undefined ||
      (Array.isArray(plan.requirements) && plan.requirements.every((id) => typeof id === 'string')))
  );
}

const EDIT_TOOLS = ['project_write_file', 'project_replace_lines', 'project_patch_file', 'project_delete_path'];

/** Steps that only wait for a running command are counted apart, so a slow build does not use up the task. */
function countSteps(parts: ReturnType<typeof getMessageParts>) {
  const all = parts ?? [];
  const starts = all.flatMap((part, index) => (part.type === 'step-start' ? [index] : []));
  const steps = starts.length > 0 ? starts.map((start, index) => all.slice(start, starts[index + 1])) : [all];
  const calls = steps.map((step) => step.filter((part) => getToolName(part)));

  const waits = calls.filter(
    (tools) =>
      tools.length > 0 &&
      tools.every((part) => {
        const output = getToolOutput(part) as Record<string, unknown> | undefined;

        return (
          getToolName(part) === 'project_get_process_output' && output?.status === 'running' && output.purpose !== 'run'
        );
      }),
  ).length;

  return { waits, steps: (starts.length > 0 ? starts.length : calls[0].length > 0 ? 1 : 0) - waits };
}

export function getAgentLoopProgress(messages: AnyMessage[], enabled: boolean) {
  const userIndex = messages.findLastIndex((message) => message.role === 'user');

  const text =
    userIndex >= 0
      ? getMessageText(messages[userIndex])
          .replace(/\[(?:Model|Provider):[^\]]*\]/g, '')
          .trim()
      : '';
  const informational =
    /^(?:(?:please|can you|could you)\s+)*(?:explain|tell me|what|where|when|why|how|which|who|find|search|research)\b/i.test(
      text,
    ) && !/\b(?:build|create|implement|make|add|change|edit|fix|update|remove|move|replace|refactor)\b/i.test(text);

  let plan: AgentPlan | undefined;
  let lastEdit = -1;
  let lastFailure = -1;
  let lastCommandFailure = -1;
  let lastEditFailure = -1;
  let testFailed = false;
  let lastPassingTest = -1;
  let lastRun = -1;
  let lastPlan = -1;
  let previewReady = false;
  let denied = false;
  let completedAt = -1;
  let blocked = false;
  let steps = 0;
  let waits = 0;
  let position = 0;

  const evidence: string[] = [];
  const starts = new Map<string, number>();

  let retryCreatePath: string | undefined;
  let installingProcessId: string | undefined;

  let pendingProjectCalls = false;

  const inspections = new Set<string>();

  let repeatedInspection = false;

  for (const message of messages.slice(userIndex + 1)) {
    if (message.role !== 'assistant') {
      continue;
    }

    const parts = getMessageParts(message) ?? [];
    const counted = countSteps(parts);
    steps += counted.steps;
    waits += counted.waits;

    for (const part of parts) {
      const name = getToolName(part);

      if (!name) {
        continue;
      }

      position++;

      const output = getToolOutput(part) as Record<string, unknown> | undefined;
      const state = getToolState(part);
      denied ||= state === 'output-denied' || output?.denied === true;

      if (
        name.startsWith('project_') &&
        (state === 'input-available' || state === 'input-streaming' || state === 'approval-requested')
      ) {
        pendingProjectCalls = true;
      }

      if (name.startsWith('project_') && state === 'output-error') {
        lastFailure = position;

        if (EDIT_TOOLS.includes(name)) {
          lastEditFailure = position;
        }
      }

      // A failed read counts too: the loop seen live was a model rereading a file that did not exist yet.
      if (
        (name === 'project_list_paths' || name === 'project_read_file') &&
        (state === 'output-available' || state === 'output-error')
      ) {
        const call = `${name} ${JSON.stringify(getToolInput(part))}`;
        repeatedInspection ||= inspections.has(call);
        inspections.add(call);
      }

      if (state !== 'output-available' || !output) {
        continue;
      }

      if (name === 'agent_complete' && output.blocked === true) {
        blocked = true;
      }

      // ripgrep exits with 1 when nothing matches: an answer, not a failure.
      const noMatches = name === 'project_search_content' && output.exitCode === 1;

      const failed =
        output.isError === true || (typeof output.exitCode === 'number' && output.exitCode !== 0 && !noMatches);

      const commandResult =
        name === 'project_run_command' || name === 'project_get_process_output' || name === 'project_run';

      const processId = typeof output.processId === 'string' ? output.processId : undefined;
      const input = commandResult ? (getToolInput(part) as Record<string, unknown> | undefined) : undefined;
      const purpose = output.purpose ?? (name === 'project_run_command' ? input?.purpose : undefined);

      if (commandResult && purpose === 'install' && processId) {
        if (output.status === 'running') {
          installingProcessId = processId;
        } else if (processId === installingProcessId && output.status === 'exited') {
          installingProcessId = undefined;
        }
      }

      if (commandResult && output.status === 'waiting-for-install' && typeof output.installProcessId === 'string') {
        installingProcessId = output.installProcessId;
      }

      if (name === 'project_stop_process' && output.stopped === true && processId === installingProcessId) {
        installingProcessId = undefined;
      }

      if (name === 'project_write_file' && failed && typeof output.retryCreatePath === 'string') {
        retryCreatePath = output.retryCreatePath;
      }

      if (!failed && output.path === retryCreatePath && (name === 'project_read_file' || output.written === true)) {
        retryCreatePath = undefined;
      }

      if (commandResult && typeof output.previewReady === 'boolean') {
        previewReady = output.previewReady;
      }

      if (name === 'project_stop_process' && output.stopped === true && output.purpose === 'run') {
        previewReady = false;
      }

      if (failed) {
        if (name.startsWith('project_')) {
          lastFailure = position;
        }

        if (EDIT_TOOLS.includes(name)) {
          lastEditFailure = position;
        }

        if (commandResult) {
          lastCommandFailure = position;

          // 127 is "command not found": no check ran, so it proves nothing about the project.
          testFailed ||= purpose === 'test' && typeof output.exitCode === 'number' && output.exitCode !== 127;
        }

        continue;
      }

      if (name === 'agent_plan' && isAgentPlan(output.plan)) {
        plan = output.plan;
        lastPlan = position;
      }

      if (name === 'agent_complete' && output.completed === true) {
        completedAt = position;
      }

      if (
        EDIT_TOOLS.includes(name) &&
        (output.written === true || output.patched === true || output.deleted === true)
      ) {
        // A retry that found the content already right still ends the failed edit.
        lastEditFailure = -1;

        if (output.changed !== false) {
          lastEdit = position;
        }
      }

      if (name === 'project_run_command' && processId) {
        starts.set(processId, position);
      }

      if (commandResult) {
        const startedAt = processId ? starts.get(processId) : undefined;

        if (
          purpose === 'run' &&
          output.status === 'exited' &&
          output.exitCode === 0 &&
          startedAt !== undefined &&
          startedAt > lastEdit
        ) {
          lastRun = position;
        }

        if (
          purpose === 'test' &&
          output.status === 'exited' &&
          output.exitCode === 0 &&
          startedAt !== undefined &&
          startedAt > lastEdit &&
          startedAt > lastFailure &&
          (lastRun > lastEdit || previewReady)
        ) {
          lastPassingTest = position;
        }
      }

      const id = getToolCallId(part);

      if (
        id &&
        name.startsWith('project_') &&
        output.status !== 'waiting-for-install' &&
        (output.status !== 'running' || output.previewReady === true)
      ) {
        evidence.push(id);
      }
    }
  }

  const tested = lastPassingTest > lastEdit && lastPassingTest > lastFailure && lastPassingTest >= 0;
  const active = enabled && userIndex >= 0 && !informational;
  const ran = (lastRun > lastEdit && lastRun >= 0) || previewReady;

  // A check that failed in this task proves there is something to check, whatever the plan says.
  const nothingToRun = plan?.nothingToRun === true && !plan.requiresPreview && !testFailed;

  // With nothing to run, only a failed edit needs repair: a missing file or an empty search is not a broken change.
  const needsRepair = nothingToRun ? lastEditFailure > lastEdit : lastFailure > Math.max(lastEdit, lastPassingTest);

  const completed =
    completedAt > lastPlan &&
    completedAt > lastEdit &&
    completedAt > lastFailure &&
    (nothingToRun ? !needsRepair : tested && ran) &&
    Boolean(plan) &&
    (!plan?.requiresPreview || previewReady) &&
    !pendingProjectCalls;
  const status = !active
    ? 'inactive'
    : denied || blocked
      ? 'blocked'
      : completed
        ? 'ready'
        : steps >= MAX_AGENT_STEPS || waits >= MAX_AGENT_STEPS
          ? 'limited'
          : 'pending';

  return {
    status,
    plan,
    edited: lastEdit >= 0,
    needsRepair,
    needsCommandRepair: !nothingToRun && lastCommandFailure > Math.max(lastEdit, lastPassingTest),
    retryCreatePath,
    installingProcessId,
    ran,
    nothingToRun,
    previewReady,
    tested,
    steps,
    evidence,
    pendingProjectCalls,
    inspectionStalled: !plan && (repeatedInspection || inspections.size >= MAX_INSPECTIONS_BEFORE_PLAN),
  };
}

export function getAgentCompletionProblems(progress: ReturnType<typeof getAgentLoopProgress>) {
  const problems: string[] = [];

  if (progress.status === 'inactive') {
    problems.push('There is no active build task.');
  }

  if (progress.pendingProjectCalls) {
    problems.push('Wait for pending project tool results before completing.');
  }

  if (!progress.plan) {
    problems.push('Record a plan with explicit completion criteria using agent_plan.');
  }

  if (progress.nothingToRun && progress.needsRepair) {
    problems.push('Repair the latest failed project tool action before completing.');
  }

  if (!progress.nothingToRun && !progress.ran) {
    problems.push('Run the app or requested program and inspect the result.');
  }

  if (progress.plan?.requiresPreview && !progress.previewReady) {
    problems.push('Confirm a running preview.');
  }

  if (!progress.nothingToRun && !progress.tested) {
    problems.push(
      'Run a relevant test/check with purpose test and confirm exit code 0 after the latest edit or failure.',
    );
  }

  return problems;
}

/** `remote`: the chat runs on the Remote runtime, where servers start from .rakit/run.json via project_run. */
export function getAgentLoopInstructions(progress: ReturnType<typeof getAgentLoopProgress>, remote = false) {
  if (progress.status === 'inactive') {
    return '';
  }

  if (progress.status === 'blocked') {
    return 'Stop using tools. Explain the blocker or denied operation and list unmet completion criteria without claiming success.';
  }

  if (progress.status === 'limited') {
    return `The ${MAX_AGENT_STEPS}-step task limit was reached. Stop using tools and report actual progress, unmet completion criteria, and checks that did not pass. Tell the user that a new message continues the work with a fresh step limit.`;
  }

  if (progress.status === 'ready') {
    return progress.nothingToRun
      ? 'The completion gate accepted this task. Summarize the relevant changed files and fulfilled criteria, and report only runs or checks that actually executed; if none did, say plainly that nothing was run or checked because the task had nothing to run. Do not start unrelated work.'
      : 'The completion gate accepted this task. Summarize the relevant changed files, passing checks, and fulfilled criteria. Do not start unrelated work.';
  }

  if (!progress.plan) {
    const nothingToRun =
      'Set nothingToRun to true only when the task changes nothing that can be executed or checked in this project (documentation or notes only, or a repository with no runnable program and no checks); never for a change to application code.';
    const unlock =
      'The editing and command tools are not missing: they become available only after agent_plan has recorded the plan.';

    return progress.inspectionStalled
      ? `You already have the inspection results; do not inspect again. Call agent_plan now with a concise plan and observable completion criteria grounded in the existing project. ${nothingToRun} ${unlock}`
      : `Use the available project tools to list files and read relevant files if you need context for the latest request. Once you have enough context, call agent_plan with a concise plan and observable completion criteria grounded in the existing project. ${nothingToRun} Record the plan before making edits or running commands. ${unlock}`;
  }

  const nextAction = progress.installingProcessId
    ? `Poll the dependency install with project_get_process_output and processId ${JSON.stringify(progress.installingProcessId)}. Wait for exit code 0 before starting the app or running checks.`
    : progress.needsCommandRepair && !progress.retryCreatePath
      ? remote
        ? 'Recover the failed command. Read its error and logTail or process output. Fix every reported error, and the same mistake elsewhere in the changed files, before running again. Then update .rakit/run.json if needed and start the app with project_run with action "up", or retry the check with project_run_command.'
        : 'Recover the failed command. Use its process output to check whether dependencies finished installing. Retry the dev server or check with project_run_command after the cause is resolved.'
      : progress.needsRepair
        ? progress.retryCreatePath
          ? `Create ${JSON.stringify(progress.retryCreatePath)} with project_write_file. Its earlier write failed validation before saving. Send path and complete valid content with real line breaks. Split long code into smaller complete files if needed. Use a numbered patch only after the file exists.`
          : 'Repair the latest failed project tool action. Use its exact error, reread the file if needed, and retry only after correcting the cause. Do not run or complete yet.'
        : !progress.edited
          ? 'Follow the plan for the existing project. Use project_run_command when you need to install dependencies or check the project before editing. Use project_write_file to create files or replace a starter placeholder with complete source. For targeted edits, use project_replace_lines after a numbered read. Implement the requested changes before reporting completion.'
          : !progress.nothingToRun && !progress.ran
            ? remote
              ? 'Finish every planned edit first, including registrations, configuration and any database migration the project needs. Once the change is complete, run the app: write or update .rakit/run.json, then call project_run with action "up". Inspect its status.'
              : 'Finish every planned edit first, including registrations, configuration and any database migration the project needs. Once the change is complete, run the app or program with project_run_command and purpose="run". Inspect its output.'
            : !progress.nothingToRun && !progress.tested
              ? 'Run the smallest relevant check now with project_run_command and purpose="test". Prefer an existing project script that checks the changed source. Wait for exit code 0; repair failures before continuing.'
              : progress.plan?.requiresPreview && !progress.previewReady
                ? 'Start or inspect the app preview now. Confirm it is running before completing.'
                : 'Call agent_complete alone and report every recorded criterion by its exact ID. The server attaches evidence from successful project tool calls automatically; do not provide process IDs, command names, or guessed evidence IDs.';

  const verify = progress.nothingToRun
    ? 'The plan recorded that this task has nothing to run or check: do not start the app, do not write or change .rakit/run.json, and do not invent a process or a check.'
    : `Run the app/program ${remote ? 'with project_run' : 'with purpose run'}; use an existing live server for follow-up UI edits. Run the smallest relevant available checks with purpose test and wait for exit code 0. If a check fails, inspect its output, patch the cause, and rerun the check. Any edit after a passing check requires fresh verification. If no automated test script exists, use an available typecheck, lint, focused runtime assertion, or smoke check and explain its limits; do not invent passing tests.`;

  return `Follow the recorded plan. Inspect any remaining relevant files, then use targeted patches. ${verify} Call agent_complete alone and report each planned criterion by its exact ID; the server attaches evidence from successful project tool calls automatically. A plan or started process alone is not completion. If work cannot proceed, report outcome blocked with a concrete reason.
NEXT REQUIRED ACTION: ${nextAction}
Do not send a prose response while this action is pending. Remaining task steps: ${MAX_AGENT_STEPS - progress.steps}. Confirmed: plan=${Boolean(progress.plan)}, edits=${progress.edited}, run=${progress.ran}, passing check after latest changes=${progress.tested}, preview=${progress.previewReady}.
Recorded criteria: ${JSON.stringify(progress.plan?.criteria ?? [])}. Report each criterion by its exact ID; the server attaches successful project tool-call evidence automatically.`;
}
