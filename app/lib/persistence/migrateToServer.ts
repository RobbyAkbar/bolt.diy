import { atom } from 'nanostores';
import { toast } from 'react-toastify';
import { getAll, getSnapshot, openIndexedDb, setSnapshot, type ServerHistory } from './db';
import * as server from './serverHistory';

export const MIGRATION_KEY = 'bolt_history_migrated_to';

/** Bumped after a run that imported chats; the sidebar reloads its list when it changes. */
export const historyMigrated = atom(0);

/** Uploads this browser's IndexedDB chats to the account once; IndexedDB is never modified. Never throws. */
export async function migrateBrowserHistory(
  serverDb: ServerHistory,
): Promise<{ migrated: number; failed: number } | 'skipped'> {
  try {
    if (localStorage.getItem(MIGRATION_KEY)) {
      return 'skipped';
    }

    const idb = await openIndexedDb();
    const chats = idb ? await getAll(idb) : [];

    if (!idb || chats.length === 0) {
      return 'skipped';
    }

    const toastId = toast.info(`Moving ${chats.length} chats to your account...`, { autoClose: false });

    let migrated = 0;
    let failed = 0;

    // Sequential on purpose: keeps load on the server low.
    for (const chat of chats) {
      try {
        const { id, existed } = await server.importChat(chat, `${chat.id}:${chat.timestamp}`);

        /*
         * An existing chat came from an earlier run: keep its server snapshot (may be newer), but retry
         * the upload when that run failed before storing one.
         */
        const snapshot =
          existed && (await server.getBlob(id, 'snapshot')) ? undefined : await getSnapshot(idb, chat.id);

        if (snapshot) {
          await setSnapshot(serverDb, id, snapshot);
        }

        migrated++;
      } catch (error) {
        console.error('Chat migration failed', chat.id, error);
        failed++;
      }
    }

    toast.dismiss(toastId);

    if (failed === 0) {
      localStorage.setItem(MIGRATION_KEY, serverDb.userId);
      toast.success(`Moved ${migrated} chats to your account.`);
    } else {
      toast.error(`Moved ${migrated} chats; ${failed} failed and will be retried on the next load.`);
    }

    if (migrated > 0) {
      historyMigrated.set(historyMigrated.get() + 1);
    }

    return { migrated, failed };
  } catch (error) {
    console.error('History migration failed', error);
    return 'skipped';
  }
}
