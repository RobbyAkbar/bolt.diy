import { BUILTIN_SHA, BUILTIN_TEMPLATES } from './builtin';
import { createTemplate, getTemplate, saveSync, type Template } from './store';
import { resolveGitAuth } from '~/lib/.server/git/auth';
import { hostClient } from '~/lib/.server/git/hosts';
import { GitHostError } from '~/lib/.server/git/hosts/types';
import { getGitHost, type GitHost } from '~/lib/.server/git/store';
import { audit } from '~/lib/.server/org/audit';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { EMPTY_MANIFEST, MANIFEST_PATH, parseTemplateManifest } from '~/lib/common/template-manifest';

/** Every segment starts with a letter, digit or `_`, so none is `.` or `..`; '' (the repository root) is also valid. */
export const SUBDIR = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,7}$/;

export class TemplateError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 502 | 503,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const noToken = () => new TemplateError(409, 'no-token', 'The Git host service token is missing or was rejected.');

async function readFromHost(token: string, host: GitHost, template: Template) {
  const client = hostClient(host, token);
  const repoPath = template.repoPath!;

  if (!(await client.getRepo(repoPath))) {
    throw new TemplateError(404, 'no-repo', 'Repository not found on the Git host.');
  }

  const sha = await client.resolveRef(repoPath, template.ref!);

  if (!sha) {
    throw new TemplateError(400, 'no-ref', 'Ref not found in the repository.');
  }

  const file = template.subdir ? `${template.subdir}/${MANIFEST_PATH}` : MANIFEST_PATH;
  const text = await client.readFile(repoPath, sha, file);

  if (text === null) {
    return { manifest: EMPTY_MANIFEST, sha };
  }

  const parsed = parseTemplateManifest(text);

  if (!parsed.ok) {
    throw new TemplateError(400, 'bad-manifest', 'Invalid template manifest.', { detail: parsed.error });
  }

  return { manifest: parsed.manifest, sha };
}

export async function syncTemplate(env: OrgEnv, context: UsageContext, id: string): Promise<Template> {
  const template = await getTemplate(env.db, id);

  if (!template) {
    throw new TemplateError(404, 'missing', 'Template not found.');
  }

  let read;

  if (template.gitHostId === null) {
    const builtin = BUILTIN_TEMPLATES.find((b) => b.slug === template.slug);

    if (!builtin) {
      throw new TemplateError(404, 'no-builtin', 'This built-in template is no longer included.');
    }

    read = { manifest: builtin.manifest, sha: BUILTIN_SHA, description: builtin.description };
  } else {
    const mk = await loadMasterKey(context);

    if (!mk) {
      throw new TemplateError(503, 'no-key', 'SECRETS_ENCRYPTION_KEY is not set.');
    }

    const host = await getGitHost(env.db, template.gitHostId, mk);

    if (!host) {
      throw new TemplateError(409, 'no-host', "This template's Git host has been deleted.");
    }

    const auth = await resolveGitAuth(env, context, host, 'read');

    if (!auth) {
      throw noToken();
    }

    try {
      read = await readFromHost(auth.token, host, template);
    } catch (error) {
      if (!(error instanceof GitHostError)) {
        throw error;
      }

      throw error.code === 'auth' ? noToken() : new TemplateError(502, 'host-failed', error.message);
    }
  }

  const saved = await saveSync(
    env.db,
    id,
    {
      ...read,
      name: read.manifest.name,
      whenToUse: read.manifest.whenToUse,
      expect: { ref: template.ref, subdir: template.subdir },
    },
    env.userId,
  );

  if (!saved) {
    throw new TemplateError(409, 'changed', 'The template changed while syncing. Sync it again.');
  }

  await audit(env, null, {
    action: 'template.synced',
    targetType: 'template',
    targetId: id,
    detail: { slug: saved.slug, sha: read.sha },
  });

  return saved;
}

/** Creates the row and syncs it; it stays hidden until an admin activates it. */
export async function installBuiltin(env: OrgEnv, slug: string): Promise<Template> {
  const builtin = BUILTIN_TEMPLATES.find((b) => b.slug === slug);

  if (!builtin) {
    throw new TemplateError(404, 'no-builtin', 'Unknown built-in template.');
  }

  const created = await createTemplate(
    env.db,
    {
      slug,
      name: builtin.name,
      description: builtin.description,
      whenToUse: builtin.manifest.whenToUse ?? null,
      stackTags: builtin.stackTags,
      gitHostId: null,
      repoPath: null,
      ref: null,
      subdir: '',
      audience: 'all',
    },
    env.userId,
  );

  if (created === 'duplicate') {
    throw new TemplateError(409, 'duplicate', 'A template with this slug already exists.');
  }

  // A built-in sync reads no request context.
  return syncTemplate(env, {}, created.id);
}
