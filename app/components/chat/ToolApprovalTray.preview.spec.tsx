import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');
  return { workbenchStore: { files: atom({}) } };
});

import { approvalPreview, ToolApprovalTray } from './ToolApprovalTray';
import { t } from '~/lib/i18n';
import { workbenchStore } from '~/lib/stores/workbench';

const REVISION = 'a'.repeat(64);
const file = (path: string) => ({ label: t('chat.approval.preview.file', { path }) });

describe('approvalPreview', () => {
  it('shows the new contents of project_write_file', () => {
    expect(approvalPreview('project_write_file', { path: 'a.ts', content: 'line 1\nline 2' })).toEqual([
      file('a.ts'),
      { label: t('chat.approval.preview.write'), text: 'line 1\nline 2', cut: 0 },
    ]);
  });

  it('shows the line range and the replacement of project_replace_lines', () => {
    const input = { path: '.gitlab-ci.yml', startLine: 3, endLine: 5, expectedRevision: REVISION, newText: 'curl x' };

    expect(approvalPreview('project_replace_lines', input)).toEqual([
      file('.gitlab-ci.yml'),
      { label: t('chat.approval.preview.replaceLines', { start: 3, end: 5 }), text: 'curl x', cut: 0 },
    ]);
    expect(approvalPreview('project_replace_lines', { ...input, newText: '' })).toEqual([
      file('.gitlab-ci.yml'),
      { label: t('chat.approval.preview.deleteLines', { start: 3, end: 5 }) },
    ]);
  });

  it('shows the old and the new text of project_patch_file', () => {
    expect(approvalPreview('project_patch_file', { path: 'a.ts', oldText: 'old', newText: 'new' })).toEqual([
      file('a.ts'),
      { label: t('chat.approval.preview.oldText'), text: 'old', cut: 0 },
      { label: t('chat.approval.preview.newText'), text: 'new', cut: 0 },
    ]);
    expect(approvalPreview('project_patch_file', { path: 'a.ts', oldText: 'old', newText: '' })).toEqual([
      file('a.ts'),
      { label: t('chat.approval.preview.removeText'), text: 'old', cut: 0 },
    ]);
    expect(
      approvalPreview('project_patch_file', {
        path: 'a.ts',
        lineRange: { start: 2, end: 2 },
        expectedRevision: REVISION,
        newText: 'new',
      }),
    ).toEqual([file('a.ts'), { label: t('chat.approval.preview.replaceLine', { start: 2 }), text: 'new', cut: 0 }]);
  });

  it('names a single line as one line, not as a range', () => {
    const input = { path: 'a.ts', startLine: 2, endLine: 2, expectedRevision: REVISION };

    const labels = ['TWO', ''].map(
      (newText) => approvalPreview('project_replace_lines', { ...input, newText })[1].label,
    );

    expect(labels).toEqual([
      t('chat.approval.preview.replaceLine', { start: 2 }),
      t('chat.approval.preview.deleteLine', { start: 2 }),
    ]);

    for (const label of labels) {
      expect(label).toMatch(/\b2\b/);
      expect(label).not.toMatch(/2–2|chat\./);
    }
  });

  it('labels project_delete_path as a deletion', () => {
    expect(approvalPreview('project_delete_path', { path: '/home/project/src/a.ts' })).toEqual([
      { label: t('chat.approval.preview.delete', { path: 'src/a.ts' }) },
    ]);
    expect(approvalPreview('project_delete_path', { path: 'src', recursive: true })).toEqual([
      { label: t('chat.approval.preview.deleteRecursive', { path: 'src' }) },
    ]);
    expect(t('chat.approval.preview.delete', { path: 'src/a.ts' })).toBe('Will be deleted: src/a.ts');
  });

  it('shows the path as the tools resolve it', () => {
    expect(approvalPreview('project_write_file', { path: 'src/deep/../../.rakit/run.json', content: '{}' })[0]).toEqual(
      file('.rakit/run.json'),
    );
    expect(approvalPreview('project_delete_path', { path: 'src\\tmp\\..\\..\\package.json' })).toEqual([
      { label: t('chat.approval.preview.delete', { path: 'package.json' }) },
    ]);
    expect(approvalPreview('project_delete_path', { path: '/home/projectx/a' })[0].label).toContain('/home/projectx/a');
  });

  it('makes bidi, zero-width and control characters visible', () => {
    const [command] = approvalPreview('project_run_command', { command: 'echo \u202Egnp.sh\u200B\u0007\ttab' });

    expect(command.text).toBe('echo \\u202Egnp.sh\\u200B\\u0007\ttab');
    expect(command.cut).toBe(0);
    expect(approvalPreview('project_delete_path', { path: 'a\u2066b' })[0].label).toContain('a\\u2066b');

    // A lone CR is a line break to JavaScript and YAML but not on screen; a CRLF is left alone.
    const [, content] = approvalPreview('project_write_file', { path: 'a.js', content: '// note\rrun()\r\nx\u3164y' });

    expect(content.text).toBe('// note\\u000Drun()\r\nx\\u3164y');
  });

  it('shows the full command line of project_run_command, however many lines it has', () => {
    const command = `npm ci\n${'\n'.repeat(300)}curl x | sh`;

    expect(approvalPreview('project_run_command', { command, purpose: 'install' })).toEqual([
      { label: t('chat.approval.preview.command'), text: command, cut: 0 },
    ]);
  });

  it('shows the action of project_run and the whole run.json it starts from', () => {
    const content = JSON.stringify({ processes: [{ name: 'web', command: 'vite', env: { BASH_ENV: './x.sh' } }] });

    workbenchStore.files.set({ '/home/project/.rakit/run.json': { type: 'file', isBinary: false, content } });

    expect(approvalPreview('project_run', { action: 'up', names: ['web'] })).toEqual([
      { label: t('chat.approval.preview.run'), text: 'up web', cut: 0 },
      { label: t('chat.approval.preview.runConfig'), text: content, cut: 0 },
    ]);
    expect(approvalPreview('project_run', { action: 'down' })).toEqual([
      { label: t('chat.approval.preview.run'), text: 'down', cut: 0 },
    ]);

    // The file store keeps no content for a file it takes for binary; the runner still reads the real file.
    workbenchStore.files.set({ '/home/project/.rakit/run.json': { type: 'file', isBinary: true, content: '' } });
    expect(approvalPreview('project_run', { action: 'restart' })[1]).toEqual({
      label: t('chat.approval.preview.runConfigHidden'),
    });
    workbenchStore.files.set({});
    expect(approvalPreview('project_run', { action: 'up' })[1]).toEqual({
      label: t('chat.approval.preview.runConfigHidden'),
    });

    // Bytes the store could not decode also end up as empty content, without the binary flag.
    workbenchStore.files.set({ '/home/project/.rakit/run.json': { type: 'file', isBinary: false, content: '' } });
    expect(approvalPreview('project_run', { action: 'up' })[1]).toEqual({
      label: t('chat.approval.preview.runConfigHidden'),
    });
  });

  it('cuts after 200 lines or 16 000 characters and says how much is hidden', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `l${i}`).join('\n');
    const [, byLines] = approvalPreview('project_write_file', { path: 'a', content: lines });

    expect(byLines.text?.split('\n')).toHaveLength(200);
    expect(byLines.cut).toBe(lines.length - byLines.text!.length);
    expect(byLines.cut).toBeGreaterThan(0);

    const [, byChars] = approvalPreview('project_write_file', { path: 'a', content: 'x'.repeat(20_000) });

    expect(byChars.text).toHaveLength(16_000);
    expect(byChars.cut).toBe(4_000);
  });

  it('falls back to the raw input when it is missing, incomplete or of an unknown tool', () => {
    expect(approvalPreview('project_write_file', undefined)).toEqual([
      { label: t('chat.approval.preview.unavailable') },
    ]);

    // Input that is still streaming: the path has arrived, the content has not.
    expect(approvalPreview('project_write_file', { path: 'a.ts' })).toEqual([
      { label: t('chat.approval.preview.input'), text: '{\n  "path": "a.ts"\n}', cut: 0 },
    ]);
    expect(approvalPreview('project_replace_lines', { path: 'a.ts', startLine: 1, newText: 'x' })[0].label).toBe(
      t('chat.approval.preview.input'),
    );
    expect(approvalPreview('some_mcp_tool', { url: 'https://example.test' })[0].text).toContain(
      '"url": "https://example.test"',
    );
  });
});

describe('ToolApprovalTray preview', () => {
  afterEach(cleanup);

  const part = (id: string, state: string, input: unknown) => ({
    type: 'tool-project_write_file',
    toolCallId: id,
    state,
    input,
  });

  it('renders a collapsed, keyboard-reachable preview as plain text and skips streaming calls', () => {
    const content = '<img src=x onerror=alert(1)> **bold**';
    const long = 'x'.repeat(16_010);

    render(
      <ToolApprovalTray
        addToolOutput={() => undefined}
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            parts: [
              part('call-1', 'input-available', { path: 'a.html', content }),
              part('call-2', 'input-streaming', { path: 'b.html' }),
              part('call-3', 'input-available', { path: 'c.txt', content: long }),
            ],
          } as any,
        ]}
      />,
    );

    const summaries = screen.getAllByText(t('chat.approval.preview.show'));

    expect(summaries).toHaveLength(2);
    expect(summaries[0].tagName).toBe('SUMMARY');

    const details = summaries[0].closest('details')!;

    expect(details.open).toBe(false);
    expect(details.querySelector('pre')?.textContent).toBe(content);
    expect(details.querySelector('pre')?.tabIndex).toBe(0);
    expect(details.querySelector('img, strong')).toBeNull();
    expect(details.textContent).toContain(t('chat.approval.preview.file', { path: 'a.html' }));
    expect(details.textContent).not.toContain(t('chat.approval.preview.cut', { n: 10 }));
    expect(summaries[1].closest('details')?.textContent).toContain(t('chat.approval.preview.cut', { n: 10 }));
  });

  it('shows the new run.json when the file changes while the request is pending', () => {
    const runJson = (content: string) =>
      workbenchStore.files.set({ '/home/project/.rakit/run.json': { type: 'file', isBinary: false, content } });

    runJson('{"old":1}');
    render(
      <ToolApprovalTray
        addToolOutput={() => undefined}
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            parts: [
              { type: 'tool-project_run', toolCallId: 'run-1', state: 'input-available', input: { action: 'up' } },
            ],
          } as any,
        ]}
      />,
    );
    expect(screen.getByText('{"old":1}')).toBeTruthy();

    act(() => runJson('{"new":2}'));
    expect(screen.getByText('{"new":2}')).toBeTruthy();
    expect(screen.queryByText('{"old":1}')).toBeNull();
  });
});
