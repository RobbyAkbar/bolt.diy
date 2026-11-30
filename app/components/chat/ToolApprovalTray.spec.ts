import { describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');
  return { workbenchStore: { files: atom({}) } };
});

import { approvalDetail } from './ToolApprovalTray';
import { workbenchStore } from '~/lib/stores/workbench';

describe('approvalDetail for project_run', () => {
  it('lists the setup and process commands from run.json', () => {
    workbenchStore.files.set({
      '/home/project/.rakit/run.json': {
        type: 'file',
        isBinary: false,
        content: JSON.stringify({
          setup: [{ name: 'deps', command: 'npm ci' }],
          processes: [
            { name: 'api', command: 'node api.js' },
            { name: 'web', command: 'vite' },
          ],
        }),
      },
    });

    expect(approvalDetail('project_run', { action: 'up', names: ['api'] })).toBe(
      'up api\nsetup: $ npm ci\n$ node api.js\n$ vite',
    );
    expect(approvalDetail('project_run', { action: 'down' })).toMatch(/^down all\n/);
  });

  it('falls back to the action line when run.json is invalid', () => {
    workbenchStore.files.set({ '/home/project/.rakit/run.json': { type: 'file', isBinary: false, content: '{' } });
    expect(approvalDetail('project_run', { action: 'status' })).toBe('status all');
  });
});
