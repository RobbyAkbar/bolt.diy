/** Client for the runtime service's container deploys (Remote projects → https://<name>.<apps domain>). */

export type DatabaseEngine = 'postgres' | 'mariadb' | 'mssql';

export const DATABASE_LABELS: Record<DatabaseEngine, string> = {
  postgres: 'PostgreSQL',
  mariadb: 'MariaDB (MySQL)',
  mssql: 'SQL Server (Express)',
};

export interface Deployment {
  name: string;
  url: string;
  port: number;
  createdAt: number;
  running: boolean;
  database?: DatabaseEngine;
}

export class DeployFailedError extends Error {
  constructor(
    message: string,
    readonly logs?: string,
  ) {
    super(message);
  }
}

// Mirrors services/runtime/src/deploy-service.ts; the service stays the authority.
const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const RESERVED = new Set(['www', 'api', 'admin', 'bolt', 'app', 'apps', 'mail', 'edge']);

async function call(path: string, init?: RequestInit) {
  const res = await (init ? fetch(`/runtime${path}`, init) : fetch(`/runtime${path}`));

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; logs?: string };
    throw new DeployFailedError(body.error ?? `Request failed (${res.status})`, body.logs);
  }

  return res;
}

export async function deployProject(
  sandboxId: string,
  name: string,
  database?: DatabaseEngine,
): Promise<{ url: string; name: string; port: number; database?: DatabaseEngine }> {
  const res = await call(`/sandboxes/${sandboxId}/deploy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(database ? { name, database } : { name }),
  });

  return res.json();
}

export async function getDeployConfig(): Promise<{ appsDomain: string }> {
  return (await call('/deploy-config')).json();
}

export async function listDeployments(): Promise<Deployment[]> {
  return (await call('/deployments')).json();
}

export async function removeDeployment(name: string) {
  await call(`/deployments/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** A valid app name from the project description, or `app-xxxxxx`. */
export function suggestAppName(description?: string): string {
  const slug = (description ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');

  if (APP_NAME.test(slug) && !RESERVED.has(slug)) {
    return slug;
  }

  return `app-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`;
}
