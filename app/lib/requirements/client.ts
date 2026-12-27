/*
 * The browser side of `.rakit/requirements.json`: running `requirements_update`, the summary card's
 * actions and marking items built. Model-facing error texts are English on purpose.
 */
import type { UIMessage } from 'ai';
import { atom } from 'nanostores';
import type { ChatMode } from '~/lib/common/chat-mode';
import type { ProjectContext } from '~/lib/common/project-context';
import {
  REQUIREMENTS_LIMITS,
  REQUIREMENTS_PATH,
  agreeAll,
  checkLimits,
  lockedItemsKept,
  markBuilt,
  mergeModelUpdate,
  parseRequirements,
  serializeRequirements,
  type Requirements,
} from '~/lib/common/requirements';
import { REQUIREMENTS_TOOL, requirementsToolDefinition } from '~/lib/common/requirements-tool';
import { getToolName, getToolOutput } from '~/lib/persistence/messageMigration';
import type { FileMap } from '~/lib/stores/files';
import { currentProject, holdsLease, sendBlock } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';
import { path } from '~/utils/path';

const FULL_PATH = path.join(WORK_DIR, REQUIREMENTS_PATH);
const LIMITS_TEXT = `${REQUIREMENTS_LIMITS.BYTES} bytes and ${REQUIREMENTS_LIMITS.ITEMS} items`;

/** Set by the Requirements panel after a human edit; the next chat request reports it once. */
export const requirementsEdited = atom(false);

/**
 * Adds the one-shot `requirementsEdited` flag to a request's project context, then clears it. A discuss request
 * carries no requirements block, so it leaves the flag for the next build or interview request.
 */
export function takeRequirementsEdited(
  projectContext: ProjectContext | undefined,
  chatMode: ChatMode | undefined,
): ProjectContext | undefined {
  if (!requirementsEdited.get() || chatMode === 'discuss') {
    return projectContext;
  }

  requirementsEdited.set(false);

  return projectContext?.requirements ? { ...projectContext, requirementsEdited: true } : projectContext;
}

/** What the summary card's buttons do; the chat registers them while it is mounted. */
export const requirementsCardActions = atom<{ build: () => Promise<boolean>; revise: () => void } | null>(null);

/** A missing or blank file is no document; a broken or oversize one is an error. */
export function readRequirements(files: FileMap): { doc: Requirements | null; error?: string } {
  const file = files[FULL_PATH];

  if (file?.type !== 'file' || file.isBinary || !file.content.trim()) {
    return { doc: null };
  }

  const parsed = parseRequirements(file.content);

  if (!parsed.ok) {
    return { doc: null, error: parsed.error };
  }

  return checkLimits(parsed.doc) ? { doc: null, error: `it is larger than ${LIMITS_TEXT}` } : { doc: parsed.doc };
}

export function applyModelUpdate(
  files: FileMap,
  input: unknown,
): { ok: true; content: string; doc: Requirements; locked: string[] } | { ok: false; error: string } {
  const parsed = requirementsToolDefinition.inputSchema.safeParse(input);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];

    return {
      ok: false,
      error: `The requirements_update input is not valid at "${issue.path.join('.')}": ${issue.message}. Send the whole document again.`,
    };
  }

  const current = readRequirements(files);

  if (current.error) {
    return {
      ok: false,
      error: `The existing ${REQUIREMENTS_PATH} is invalid (${current.error}), so it was not changed. The user must fix ${REQUIREMENTS_PATH} first; tell them so.`,
    };
  }

  const doc = mergeModelUpdate(current.doc, parsed.data.document);

  if (checkLimits(doc)) {
    return {
      ok: false,
      error: `The requirements would exceed ${LIMITS_TEXT} (agreed items are always kept), so nothing was saved. Shorten the document.`,
    };
  }

  return {
    ok: true,
    content: serializeRequirements(doc),
    doc,
    locked: lockedItemsKept(current.doc, parsed.data.document),
  };
}

export async function writeRequirements(content: string): Promise<void> {
  if ((await workbenchStore.saveFileContent(FULL_PATH, content)) === false) {
    throw new Error(`${REQUIREMENTS_PATH} could not be written`);
  }
}

/** Runs `requirements_update` in the browser, with no approval step. The result goes back to the model. */
export async function runRequirementsTool(input: unknown): Promise<Record<string, unknown>> {
  // The server refuses an interview turn without the lease; this only guards a lease lost mid-turn.
  if (sendBlock('interview')) {
    return { isError: true, error: 'This user cannot edit the project right now, so nothing was saved.' };
  }

  const result = applyModelUpdate(workbenchStore.files.get(), input);

  if (!result.ok) {
    return { isError: true, error: result.error };
  }

  try {
    await writeRequirements(result.content);
  } catch (error) {
    return {
      isError: true,
      error: `Saving ${REQUIREMENTS_PATH} failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return {
    saved: true,
    items: result.doc.items.length,
    done: (input as { done: boolean }).done,

    // Without this the model only sees "saved" and tells the user a change was made that was not.
    ...(result.locked.length > 0 && {
      locked: result.locked,
      note: `${result.locked.join(', ')} already built or accepted, so kept exactly as stored: your change there was NOT saved. Tell the user; only they can change it, in the Requirements panel.`,
    }),
  };
}

/** Ids a passing `agent_complete` reports; [] for a blocked or failed one. */
export function completedRequirementIds(output: unknown): string[] {
  const o = output as { completed?: unknown; requirements?: unknown } | null | undefined;

  return o?.completed === true && Array.isArray(o.requirements)
    ? o.requirements.filter((id): id is string => typeof id === 'string')
    : [];
}

/** After a passing `agent_complete`, its agreed items become `dibangun`. Writes only on a change. */
export async function recordBuiltRequirements(parts: unknown[] | undefined): Promise<void> {
  const ids = (parts ?? [])
    .filter((part) => getToolName(part) === 'agent_complete')
    .flatMap((part) => completedRequirementIds(getToolOutput(part)));

  if (!ids.length || (currentProject.get() && !holdsLease())) {
    return;
  }

  const { doc } = readRequirements(workbenchStore.files.get());

  if (!doc) {
    return;
  }

  const built = markBuilt(doc, ids);

  if (built.changed) {
    await writeRequirements(serializeRequirements(built.doc));
  }
}

/** [Bangun aplikasinya]: every proposed item becomes agreed. False when there is no usable file or no build may be sent. */
export async function agreeRequirements(): Promise<boolean> {
  const { doc } = readRequirements(workbenchStore.files.get());

  if (!doc || sendBlock('build')) {
    return false;
  }

  await writeRequirements(serializeRequirements(agreeAll(doc)));

  return true;
}

/** A chat reopened mid-interview (its last assistant message called requirements_update) starts in interview mode. */
export function initialChatMode(messages: UIMessage[]): ChatMode {
  const last = messages.findLast((m) => m.role === 'assistant');

  return last?.parts.some((part) => getToolName(part) === REQUIREMENTS_TOOL) ? 'interview' : 'build';
}
