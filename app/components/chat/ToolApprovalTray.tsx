import { useStore } from '@nanostores/react';
import { AnimatePresence, motion } from 'framer-motion';
import { useMemo, useState } from 'react';
import { skipsApproval } from '~/lib/common/requirements-tool';
import { t } from '~/lib/i18n';
import {
  getMessageParts,
  getToolCallId,
  getToolInput,
  getToolName,
  getToolState,
  isToolCallPart,
  type AnyMessage,
} from '~/lib/persistence/messageMigration';
import { useToolAccessStore } from '~/lib/stores/toolAccess';
import { workbenchStore } from '~/lib/stores/workbench';
import { TOOL_EXECUTION_APPROVAL } from '~/utils/constants';
import { path } from '~/utils/path';

type ApprovalMessage = AnyMessage & { id?: string };
type ToolOutputHandler = (options: { tool: string; toolCallId: string; output: unknown }) => void;

export function ToolApprovalTray({
  messages = [],
  addToolOutput,
}: {
  messages?: ApprovalMessage[];
  addToolOutput: ToolOutputHandler;
}) {
  const fullAccess = useToolAccessStore((state) => state.mode === 'full-access');
  const [respondingIds, setRespondingIds] = useState<Set<string>>(new Set());

  // The project_run preview reads .rakit/run.json: render again when the files change.
  useStore(workbenchStore.files);

  const pending = useMemo(
    () =>
      messages.flatMap((message) =>
        (getMessageParts(message) ?? [])
          .filter(
            (part) =>
              isToolCallPart(part) && getToolState(part) === 'input-available' && !skipsApproval(getToolName(part)),
          )
          .map((part) => ({ id: getToolCallId(part), name: getToolName(part), input: getToolInput(part) }))
          .filter((tool): tool is { id: string; name: string; input: unknown } => Boolean(tool.id && tool.name)),
      ),
    [messages],
  );

  const respond = (tool: { id: string; name: string; input: unknown }, approved: boolean) => {
    if (respondingIds.has(tool.id)) {
      return;
    }

    setRespondingIds((ids) => new Set(ids).add(tool.id));
    addToolOutput({
      tool: tool.name,
      toolCallId: tool.id,
      output: approved ? TOOL_EXECUTION_APPROVAL.APPROVE : TOOL_EXECUTION_APPROVAL.REJECT,
    });
  };

  return (
    <AnimatePresence initial={false}>
      {!fullAccess && pending.length > 0 && (
        <motion.section
          key="tool-approval-tray"
          initial={{ opacity: 0, y: 24, height: 0 }}
          animate={{ opacity: 1, y: 0, height: 'auto' }}
          exit={{ opacity: 0, y: 24, height: 0 }}
          transition={{ duration: 0.2 }}
          className="overflow-hidden rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 shadow-lg"
          aria-label="Tool approval requests"
        >
          <div className="px-3 py-2 text-sm text-bolt-elements-textSecondary">Accept these tool requests?</div>
          <ul className="max-h-[50vh] divide-y divide-bolt-elements-borderColor overflow-y-auto">
            {pending.map((tool) => {
              const responding = respondingIds.has(tool.id);
              return (
                <li key={tool.id} className="px-3 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-sm text-bolt-elements-textPrimary">{tool.name}</span>
                      {approvalDetail(tool.name, tool.input) && (
                        <span className="truncate text-xs text-bolt-elements-textSecondary">
                          {approvalDetail(tool.name, tool.input)}
                        </span>
                      )}
                    </span>
                    <div className="flex shrink-0 gap-2">
                      <button
                        type="button"
                        disabled={responding}
                        onClick={() => respond(tool, false)}
                        className="rounded-md border border-bolt-elements-borderColor px-3 py-1.5 text-xs text-bolt-elements-textSecondary hover:text-bolt-elements-textPrimary disabled:opacity-50"
                      >
                        Reject
                      </button>
                      <button
                        type="button"
                        disabled={responding}
                        onClick={() => respond(tool, true)}
                        className="rounded-md bg-accent-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-600 disabled:opacity-50"
                      >
                        {responding ? 'Sending…' : 'Accept'}
                      </button>
                    </div>
                  </div>
                  <details className="mt-1 text-xs text-bolt-elements-textSecondary">
                    <summary className="cursor-pointer">{t('chat.approval.preview.show')}</summary>
                    {approvalPreview(tool.name, tool.input).map((section, index) => (
                      <div key={index} className="mt-1">
                        <div className="whitespace-pre-wrap break-all font-medium text-bolt-elements-textPrimary">
                          {section.label}
                        </div>
                        {section.text !== undefined && (
                          <pre
                            tabIndex={0}
                            className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-bolt-elements-background-depth-1 p-2 text-bolt-elements-textPrimary"
                          >
                            {section.text}
                          </pre>
                        )}
                        {!!section.cut && (
                          <div className="mt-1 font-medium text-bolt-elements-textPrimary">
                            {t('chat.approval.preview.cut', { n: section.cut })}
                          </div>
                        )}
                      </div>
                    ))}
                  </details>
                </li>
              );
            })}
          </ul>
        </motion.section>
      )}
    </AnimatePresence>
  );
}

export function approvalDetail(name: string, rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object') {
    return undefined;
  }

  const input = rawInput as Record<string, unknown>;

  if (name === 'project_run') {
    const names = Array.isArray(input.names) && input.names.length > 0 ? input.names.join(', ') : 'all';
    const file = workbenchStore.files.get()['/home/project/.rakit/run.json'];

    let commands: string[] = [];

    try {
      const parsed = file?.type === 'file' ? JSON.parse(file.content) : undefined;

      const lines = (items: unknown, prefix: string) =>
        (Array.isArray(items) ? items : [])
          .map((p: { command?: unknown }) => p?.command)
          .filter((c: unknown): c is string => typeof c === 'string')
          .map((c: string) => `${prefix}$ ${c}`);
      commands = [...lines(parsed?.setup, 'setup: '), ...lines(parsed?.processes, '')];
    } catch {
      // Invalid run.json: show just the action.
    }

    return [`${String(input.action)} ${names}`, ...commands].join('\n');
  }

  const target = typeof input.path === 'string' && input.path ? displayPath(input.path) : undefined;
  const query = typeof input.query === 'string' ? input.query : undefined;
  const command = typeof input.command === 'string' ? input.command : undefined;
  const url = typeof input.url === 'string' ? input.url : undefined;
  const detail = target || query || command || url;

  return detail ? `${name === 'project_run_command' ? '$ ' : ''}${detail}` : undefined;
}

const PREVIEW_MAX_LINES = 200;
const PREVIEW_MAX_CHARS = 16_000;

/*
 * Bidi controls, zero-width, blank-looking and control characters make text read differently from what is
 * written or run. A CR stays only in a CRLF or at the very end (a CRLF the bound cut in two).
 */
const HIDDEN_CHARS = /(?!\r\n|\r$|[\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034F\u115F\u1160\u2800\u3164\uFFA0]/gu;

function showHidden(text: string): string {
  return text.replace(HIDDEN_CHARS, (c) => `\\u${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
}

/** The path as the tools resolve it (`projectPath` in projectMcp.ts), so `a/../b` shows as `b`. */
function displayPath(input: string): string {
  return showHidden(path.normalize(input.trim().replace(/\\/g, '/')).replace(/^\/home\/project(\/|$)/, ''));
}

/** `text` is rendered as plain text; `cut` is the number of characters left out of it. */
export type ApprovalPreviewSection = { label: string; text?: string; cut?: number };

function previewSection(label: string, full: string, maxLines = PREVIEW_MAX_LINES): ApprovalPreviewSection {
  const shown = full.split('\n', maxLines).join('\n').slice(0, PREVIEW_MAX_CHARS);

  return { label, text: showHidden(shown), cut: full.length - shown.length };
}

/** What accepting the tool call will do, for the reader of the approval tray. */
export function approvalPreview(name: string, rawInput: unknown): ApprovalPreviewSection[] {
  const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  const newText = typeof input.newText === 'string' ? input.newText : undefined;
  const file = typeof input.path === 'string' && input.path ? displayPath(input.path) : undefined;
  const target = { label: t('chat.approval.preview.file', { path: file ?? '' }) };

  if (name === 'project_write_file' && file && typeof input.content === 'string') {
    return [target, previewSection(t('chat.approval.preview.write'), input.content)];
  }

  if ((name === 'project_replace_lines' || name === 'project_patch_file') && file && newText !== undefined) {
    const range = input.lineRange as { start?: unknown; end?: unknown } | null | undefined;

    const [start, end] =
      name === 'project_replace_lines' ? [input.startLine, input.endLine] : [range?.start, range?.end];

    if (typeof start === 'number' && typeof end === 'number') {
      // One line reads "Line 2", not "Lines 2–2".
      const lines = start === end ? 'Line' : 'Lines';

      return newText === ''
        ? [target, { label: t(`chat.approval.preview.delete${lines}`, { start, end }) }]
        : [target, previewSection(t(`chat.approval.preview.replace${lines}`, { start, end }), newText)];
    }

    if (name === 'project_patch_file' && typeof input.oldText === 'string') {
      return newText === ''
        ? [target, previewSection(t('chat.approval.preview.removeText'), input.oldText)]
        : [
            target,
            previewSection(t('chat.approval.preview.oldText'), input.oldText),
            previewSection(t('chat.approval.preview.newText'), newText),
          ];
    }
  }

  if (name === 'project_delete_path' && file) {
    const key = input.recursive === true ? 'chat.approval.preview.deleteRecursive' : 'chat.approval.preview.delete';

    return [{ label: t(key, { path: file }) }];
  }

  if (name === 'project_run_command' && typeof input.command === 'string') {
    // A command is shown whole: only the character bound applies.
    return [previewSection(t('chat.approval.preview.command'), input.command, PREVIEW_MAX_CHARS)];
  }

  if (name === 'project_run' && typeof input.action === 'string') {
    const names = Array.isArray(input.names) ? input.names : [];
    const sections = [previewSection(t('chat.approval.preview.run'), [input.action, ...names].join(' '))];
    const config = workbenchStore.files.get()['/home/project/.rakit/run.json'];

    // The whole file, not just the commands: cwd and env decide what a command does.
    if (input.action === 'up' || input.action === 'restart') {
      sections.push(
        config?.type === 'file' && !config.isBinary && config.content
          ? previewSection(t('chat.approval.preview.runConfig'), config.content)
          : { label: t('chat.approval.preview.runConfigHidden') },
      );
    }

    return sections;
  }

  // Unknown tool, or input that does not have the expected fields: show it as it is.
  const json = rawInput === undefined ? undefined : JSON.stringify(rawInput, null, 2);

  return json === undefined
    ? [{ label: t('chat.approval.preview.unavailable') }]
    : [previewSection(t('chat.approval.preview.input'), json)];
}
