/*
 * Test-only D1 stand-in over node:sqlite. Never import from app code: the server
 * runs in workerd, where node:sqlite does not exist. Covers only the calls the
 * usage store makes (prepare/bind/run/all/first/batch).
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export function createTestD1(path = ':memory:'): D1Database {
  const sqlite = new DatabaseSync(path);

  const prepare = (sql: string, params: SQLInputValue[] = []): any => ({
    sql,
    params,
    bind: (...values: SQLInputValue[]) => prepare(sql, values),
    run: async () => {
      const result = sqlite.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    },
    all: async () => ({ success: true, results: sqlite.prepare(sql).all(...params), meta: {} }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
  });

  // Like D1's batch: all statements in one transaction, rolled back if any fails.
  const batch = async (statements: { sql: string; params: SQLInputValue[] }[]) => {
    sqlite.exec('BEGIN');

    try {
      const out = statements.map((s) => {
        const result = sqlite.prepare(s.sql).run(...s.params);
        return { success: true, results: [], meta: { changes: Number(result.changes) } };
      });

      sqlite.exec('COMMIT');

      return out;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  };

  return { prepare: (sql: string) => prepare(sql), batch } as unknown as D1Database;
}
