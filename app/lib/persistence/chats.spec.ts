import { afterEach, describe, expect, it, vi } from 'vitest';

const getMessagesByIdRaw = vi.hoisted(() => vi.fn());

vi.mock('./db', () => ({
  getAll: async () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  getMessagesByIdRaw,
  isServerHistory: () => true,
}));
vi.mock('./serverHistory', () => ({}));

import { getAllChats } from './chats';

afterEach(() => vi.restoreAllMocks());

describe('getAllChats (server mode)', () => {
  it('keeps readable chats and logs the id of each failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getMessagesByIdRaw.mockImplementation(async (_db, id: string) => {
      if (id === 'b') {
        throw new Error('boom');
      }

      return id === 'c' ? undefined : { id };
    });

    expect(await getAllChats({ kind: 'server', userId: 'u' } as any)).toEqual([{ id: 'a' }]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('b'), expect.any(Error));
  });
});
