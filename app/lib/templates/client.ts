/** Browser side of the template catalog (`/api/templates`, `/api/projects/<id>/template`). */
import { atom } from 'nanostores';
import { request } from '~/components/repos/api';
import type { TemplateVariable } from '~/lib/common/template-manifest';
import { t } from '~/lib/i18n';
import { settleWorkspace } from '~/lib/persistence/projectWorkspace';
import { createProject } from '~/lib/persistence/serverProjects';
import { runtime } from '~/lib/runtime-adapter';
import { loadSavePoints } from '~/lib/savepoints/client';
import { currentProject, enterProject, holdsLease } from '~/lib/stores/project';

// Type-only mirrors of the server's CatalogEntry, TemplateView and Suggestion (server types cannot be imported here).
export type CatalogEntry = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  whenToUse: string | null;
  stackTags: string[];
  icon: string | null;
  requires: string[];
  variables: TemplateVariable[];
};

export type TemplateView = {
  template: { id: string; slug: string; name: string } | null;
  state: 'none' | 'running' | 'applied' | 'failed';
  step?: 'check' | 'fetch' | 'generate' | 'setup' | 'commit';
  sha?: string;
  failure?: { code: string; error: string; detail?: string };
  setupFailed?: { command: string; tail: string };
  protectedPaths: string[];
};

export type Suggestion = { templateId: string; name: string; reason: string; title: string };

export type ApplyResult = { ok: true } | { ok: false; code: string; error: string; detail?: string };

type ApplyInput = {
  templateId: string;
  projectName: string;
  variables?: Record<string, string>;
  replace?: boolean;
};

const POLL_MS = 2_000;
const POLL_LIMIT_MS = 20 * 60_000;

export const templateState = atom<{ projectId: string; view: TemplateView } | null>(null);

// A view (a kept failure above all) never outlives its project being open.
currentProject.listen((project) => {
  const shown = templateState.get();

  if (shown && shown.projectId !== project?.id) {
    templateState.set(null);
  }
});

const url = (id: string) => `/api/projects/${encodeURIComponent(id)}/template`;

const failed = (code: string, error = ''): ApplyResult => ({ ok: false, code, error });

let catalog: Promise<CatalogEntry[]> | undefined;

/** Once per page load; [] when the request fails. */
export function loadCatalog(): Promise<CatalogEntry[]> {
  catalog ??= request('GET', '/api/templates').then(({ ok, body }) => (ok ? (body?.templates ?? []) : []));

  return catalog;
}

/** Brings the open project and its workspace up to what a finished view says. */
async function conclude(view: TemplateView) {
  const open = currentProject.get()!;

  if (view.state !== 'applied') {
    // The server has released the claim: the chat must not keep waiting for this template.
    if (open.templateId && !open.templateSha) {
      currentProject.set({ ...open, templateId: null });
    }

    return;
  }

  if (open.templateSha) {
    return;
  }

  currentProject.set({ ...open, templateSha: view.sha });

  // The files bypassed the watcher. A failed refresh must not make the template look failed.
  const { workbenchStore } = await import('~/lib/stores/workbench');
  await workbenchStore.loadTree().catch((error) => console.warn('Reloading the file tree failed', error));
  await settleWorkspace();
  await loadSavePoints().catch((error) => console.warn('Reloading save points failed', error));
}

let polls = 0;
let following: Promise<TemplateView | null>;

/** Asks until the view is no longer `running`; null = the project was left or the time ran out. A newer call takes over. */
function follow(projectId: string): Promise<TemplateView | null> {
  const mine = ++polls;
  const left = () => currentProject.get()?.id !== projectId;

  following = (async () => {
    const until = Date.now() + POLL_LIMIT_MS;

    while (Date.now() < until && !left()) {
      if (mine !== polls) {
        return following;
      }

      const { ok, body } = await request('GET', url(projectId));

      if (mine === polls && !left() && ok && body?.state) {
        templateState.set({ projectId, view: body });

        if (body.state !== 'running') {
          await conclude(body);

          return body as TemplateView;
        }
      }

      if (mine === polls) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    }

    return null;
  })();

  return following;
}

/** The open project's view into `templateState`; keeps asking every 2 s while it says `running` (at most 20 min). */
export async function loadTemplateView(): Promise<void> {
  const id = currentProject.get()?.id;
  const shown = templateState.get();

  // A failure stays: the server has released the claim, so asking again would only answer `none`.
  if (!id || (shown?.projectId === id && shown.view.state === 'failed')) {
    return;
  }

  await follow(id);
}

let last: { input: ApplyInput; projectId: string | undefined } | undefined;

export async function applyTemplate(input: ApplyInput): Promise<ApplyResult> {
  const run = { input, projectId: currentProject.get()?.id };
  last = run;
  templateState.set(null);

  const { projectName, ...init } = input;

  try {
    if (!currentProject.get()) {
      const created = await createProject(projectName);
      run.projectId = (await enterProject(created.id)).id;
    }

    if (!holdsLease()) {
      return failed('not-held');
    }

    const remote = (await runtime).remote;

    if (!remote) {
      return failed('webcontainer', t('template.fail.webcontainer'));
    }

    // Opens the sandbox.
    await remote.sandboxId();
  } catch (error) {
    const { code, message } = error as Error & { code?: string };

    return failed(code ?? 'other', message);
  }

  const id = run.projectId!;

  if (currentProject.get()?.id !== id) {
    return failed('left');
  }

  const res = await request('POST', url(id), { op: 'init', ...init });
  const open = currentProject.get();

  if (open?.id !== id) {
    return failed('left');
  }

  if (!res.ok) {
    const { error, code = 'other', detail } = res.body;
    const failure = { code, error, ...(detail ? { detail } : {}) };
    templateState.set({
      projectId: id,
      view: { template: null, state: 'failed', failure, protectedPaths: [] },
    });

    return { ok: false, ...failure };
  }

  currentProject.set({ ...open, templateId: input.templateId });

  if (res.body?.state) {
    templateState.set({ projectId: id, view: res.body });
  }

  const view = await follow(id);

  if (view?.state === 'applied') {
    return { ok: true };
  }

  if (view?.state === 'failed') {
    return { ok: false, ...view.failure! };
  }

  if (view) {
    return failed('interrupted');
  }

  return failed(currentProject.get()?.id === id ? 'timeout' : 'left');
}

/** The last `applyTemplate` of this page load again, emptying the workspace; only for the project it was meant for. */
export async function retryTemplate(): Promise<ApplyResult> {
  if (!last || last.projectId !== currentProject.get()?.id) {
    return failed('left');
  }

  return applyTemplate({ ...last.input, replace: true });
}

export async function suggestTemplate(text: string): Promise<{ suggestion: Suggestion | null; count: number }> {
  const { ok, body } = await request('POST', '/api/templates/suggest', { text });

  return ok && body ? body : { suggestion: null, count: 0 };
}

/** Of the open project, [] unless its template is applied. */
export function protectedPaths(): string[] {
  const shown = templateState.get();

  return shown && shown.projectId === currentProject.get()?.id && shown.view.state === 'applied'
    ? shown.view.protectedPaths
    : [];
}
