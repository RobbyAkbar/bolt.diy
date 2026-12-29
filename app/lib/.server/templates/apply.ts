import { z } from 'zod';
import { getTemplate, inCatalog, listTemplates, type Template } from './store';
import { TemplateError } from './sync';
import { resolveGitAuth } from '~/lib/.server/git/auth';
import { hostClient } from '~/lib/.server/git/hosts';
import { getGitHost } from '~/lib/.server/git/store';
import { gitAuthor } from '~/lib/.server/git/workflow';
import { audit } from '~/lib/.server/org/audit';
import type { OrgEnv } from '~/lib/.server/org/auth';
import type { ProjectEnv } from '~/lib/.server/projects/access';
import {
  adoptProjectName,
  claimTemplate,
  getProject,
  markTemplateApplied,
  releaseTemplate,
} from '~/lib/.server/projects/store';
import { callRuntime, RUNTIME_UNREACHABLE, RuntimeError } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';
import {
  EMPTY_MANIFEST,
  generatorArgv,
  resolveVariables,
  type TemplateManifest,
  type TemplateVariable,
} from '~/lib/common/template-manifest';

export type CatalogEntry = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  whenToUse: string | null;
  stackTags: string[];
  icon: string | null;
  requires: string[];
  variables: TemplateVariable[]; // [] for a business user
};

/** Mirror of the runtime's TemplateStep (services/runtime/src/template-init.ts). */
export type TemplateStep = 'check' | 'fetch' | 'generate' | 'setup' | 'commit';

/** Mirror of the runtime's TemplateJob (services/runtime/src/template-jobs.ts). */
type TemplateJob =
  | { state: 'running'; step: TemplateStep }
  | { state: 'done'; head: string; sha: string; setupFailed?: { command: string; tail: string } }
  | { state: 'failed'; code: string; error: string; detail?: string };

export type TemplateView = {
  template: { id: string; slug: string; name: string } | null;
  state: 'none' | 'running' | 'applied' | 'failed';
  step?: TemplateStep;
  sha?: string;
  failure?: { code: string; error: string; detail?: string };
  setupFailed?: { command: string; tail: string };
  protectedPaths: string[];
};

const jobAnswer: z.ZodType<{ job: TemplateJob | null }> = z.object({
  job: z
    .discriminatedUnion('state', [
      z.object({ state: z.literal('running'), step: z.enum(['check', 'fetch', 'generate', 'setup', 'commit']) }),
      z.object({
        state: z.literal('done'),
        head: z.string(),
        sha: z.string().min(1),
        setupFailed: z.object({ command: z.string(), tail: z.string() }).optional(),
      }),
      z.object({
        state: z.literal('failed'),
        code: z.string(),
        error: z.string(),
        detail: z.string().optional(),
      }),
    ])
    .nullable(),
});

const logAnswer = z.object({ commits: z.array(z.object({ subject: z.string() })) });

/** The runtime refuses a generator item outside 1..500 characters. */
const ARG_CHARS = 500;

const sandboxPath = (env: ProjectEnv, route: string) =>
  `/runtime/internal/sandboxes/${encodeURIComponent(env.project.sandboxId)}/${route}`;

const brief = ({ id, slug, name }: Template) => ({ id, slug, name });

export async function catalogFor(env: OrgEnv): Promise<CatalogEntry[]> {
  return (await listTemplates(env.db))
    .filter((t) => inCatalog(t, env.user.role))
    .map(({ id, slug, name, description, whenToUse, stackTags, icon, manifest }) => ({
      id,
      slug,
      name,
      description,
      whenToUse,
      stackTags,
      icon,
      requires: manifest?.generator?.requires ?? [],
      variables: env.user.role === 'business' ? [] : (manifest?.variables ?? []),
    }));
}

const badVariable = (key?: string) =>
  new TemplateError(400, 'bad-variable', 'Invalid template variable value.', { key });

function checkedArgv(manifest: TemplateManifest, command: string, values: Record<string, string>): string[] {
  const argv = generatorArgv(command, values);
  const bad = argv.findIndex((item) => item === '' || item.length > ARG_CHARS);

  if (bad >= 0) {
    // Without values the placeholders stay, so the same position names the variables of the refused item.
    const token = generatorArgv(command, {})[bad];

    throw badVariable(manifest.variables.find(({ key }) => token.includes(`{{${key}}}`))?.key);
  }

  return argv;
}

/** The clone URL and auth header go to the runtime only. */
async function remoteSource(env: ProjectEnv, context: UsageContext, template: Template) {
  const host = template.gitHostId ? await getGitHost(env.db, template.gitHostId, await loadMasterKey(context)) : null;

  if (!host) {
    throw new TemplateError(409, 'no-host', "This template's Git host has been deleted.");
  }

  const auth = await resolveGitAuth(env, context, host, 'read');

  if (!auth) {
    throw new TemplateError(503, 'no-token', 'The Git host service token is missing or cannot be read.');
  }

  const client = hostClient(host, auth.token);

  return {
    remote: { url: client.cloneUrl(template.repoPath!), authHeader: client.authHeader() },
    subdir: template.subdir,
  };
}

/** The runtime may have started the job: no answer came, or a 2xx whose body could not be read. */
const outcomeUnknown = (error: unknown) => !(error instanceof RuntimeError) || error.message === RUNTIME_UNREACHABLE;

/** Fixed messages: the runtime's own text is never forwarded. */
function startFailure({ status }: RuntimeError): TemplateError {
  if (status === 409) {
    return new TemplateError(409, 'not-running', 'The workspace is not running yet.');
  }

  return status === 400
    ? new TemplateError(400, 'invalid', 'The sandbox service refused the template.')
    : new TemplateError(503, 'unavailable', 'The sandbox service is unreachable.');
}

export async function startTemplateInit(
  env: ProjectEnv,
  context: UsageContext,
  input: { templateId: string; projectName?: string; variables?: Record<string, string>; replace?: boolean },
): Promise<TemplateView> {
  const { db, project, user } = env;

  if (project.templateSha) {
    throw new TemplateError(409, 'already-applied', 'This project already uses a template.');
  }

  if (project.repoPath) {
    throw new TemplateError(409, 'repo-project', 'A project from a repository cannot use a template.');
  }

  const template = await getTemplate(db, input.templateId);

  if (!template || !inCatalog(template, user.role)) {
    throw new TemplateError(404, 'not-in-catalog', 'The template is not in the catalog.');
  }

  const manifest = template.manifest ?? EMPTY_MANIFEST;

  const resolved = resolveVariables(
    manifest,
    user.role === 'business' ? undefined : input.variables,
    input.projectName ?? project.name,
  );

  if (!resolved.ok) {
    throw badVariable(resolved.key);
  }

  const { values } = resolved;
  const generator = manifest.generator ? checkedArgv(manifest, manifest.generator.command, values) : null;
  const source = generator ? null : await remoteSource(env, context, template);

  // Before the claim: a failure here must not leave one behind.
  if (input.projectName) {
    await adoptProjectName(db, project.id, input.projectName);
  }

  let started: TemplateView = {
    template: brief(template),
    state: 'running',
    step: 'check',
    protectedPaths: [],
  };

  if (!(await claimTemplate(db, project.id, template.id))) {
    if ((await getProject(db, project.id))?.templateId === template.id) {
      return started;
    }

    throw new TemplateError(409, 'busy', 'This project is being set up with another template.');
  }

  try {
    await callRuntime(
      context,
      sandboxPath(env, 'template-init'),
      {
        slug: template.slug,
        sha: template.syncedSha,
        author: gitAuthor(user),
        source,
        generator,
        variableFiles: manifest.variableFiles,
        values,
        setup: manifest.setup,
        requires: manifest.generator?.requires ?? [],
        ...(input.replace === true ? { replace: true } : {}),
      },
      15_000,
    );
  } catch (error) {
    console.error('[template] init call failed', error instanceof RuntimeError ? error.status : 'unexpected answer');

    if (!outcomeUnknown(error)) {
      await releaseTemplate(db, project.id);
      throw startFailure(error as RuntimeError);
    }

    // The claim stays and the next poll decides; released, another template could adopt this one's running job.
    started = { template: brief(template), state: 'running', protectedPaths: [] };
  }

  // A poll between the claim and the start reads the previous job and releases the claim; a no-op otherwise.
  await claimTemplate(db, project.id, template.id);

  return started;
}

/** The template's job; without one (the runtime restarted), what the history of the workspace tells. Throws on no answer. */
async function readJob(env: ProjectEnv, context: UsageContext, slug: string): Promise<TemplateJob> {
  const { job } = jobAnswer.parse(await callRuntime(context, sandboxPath(env, 'template-status'), {}, 5_000));

  if (job) {
    return job;
  }

  const { commits } = logAnswer.parse(await callRuntime(context, sandboxPath(env, 'git'), { op: 'log', limit: 50 }));

  // "Dari template": commits made before the app was English only.
  const prefixes = [`From template ${slug}@`, `Dari template ${slug}@`];

  const sha = commits.flatMap(({ subject }) =>
    prefixes.filter((prefix) => subject.startsWith(prefix)).map((prefix) => subject.slice(prefix.length)),
  )[0];

  return sha
    ? { state: 'done', head: '', sha }
    : { state: 'failed', code: 'interrupted', error: 'Template setup stopped before it finished.' };
}

export async function templateView(env: ProjectEnv, context: UsageContext, request: Request): Promise<TemplateView> {
  const { db } = env;
  const project = (await getProject(db, env.project.id)) ?? env.project;
  const none: TemplateView = { template: null, state: 'none', protectedPaths: [] };

  if (!project.templateId) {
    return none;
  }

  const template = await getTemplate(db, project.templateId);
  const protectedPaths = template?.manifest?.protectedPaths ?? [];

  if (project.templateSha) {
    return { template: template && brief(template), state: 'applied', sha: project.templateSha, protectedPaths };
  }

  if (!template) {
    // A claim can race an admin's delete.
    await releaseTemplate(db, project.id);

    return none;
  }

  const base = { template: brief(template), protectedPaths: [] };

  let job: TemplateJob;

  try {
    job = await readJob(env, context, template.slug);
  } catch (error) {
    console.error('[template] status call failed', error instanceof RuntimeError ? error.status : 'unexpected answer');

    return { ...base, state: 'running' };
  }

  if (job.state === 'running') {
    return { ...base, state: 'running', step: job.step };
  }

  if (job.state === 'failed') {
    await releaseTemplate(db, project.id);

    const { state, ...failure } = job;

    return { ...base, state, failure };
  }

  const { sha, setupFailed } = job;

  if (await markTemplateApplied(db, project.id, template.id, sha)) {
    await audit(env, request, {
      action: 'project.template_applied',
      targetType: 'project',
      targetId: project.id,
      projectId: project.id,
      detail: { slug: template.slug, sha },
    });
  }

  return { ...base, state: 'applied', sha, protectedPaths, ...(setupFailed ? { setupFailed } : {}) };
}
