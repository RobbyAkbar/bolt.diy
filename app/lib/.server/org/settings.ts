import { migrate } from '~/lib/.server/db/migrations';

export async function getOrgSetting<T>(db: D1Database, key: string): Promise<T | null> {
  await migrate(db);

  const row = await db.prepare('SELECT value FROM org_settings WHERE key = ?').bind(key).first<{ value: string }>();

  return row ? (JSON.parse(row.value) as T) : null;
}

export async function setOrgSetting(db: D1Database, key: string, value: unknown, updatedBy: string): Promise<void> {
  await migrate(db);
  await db
    .prepare(
      'INSERT INTO org_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    )
    .bind(key, JSON.stringify(value), updatedBy, new Date().toISOString())
    .run();
}
