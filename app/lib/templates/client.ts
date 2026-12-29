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

type Failure = { code: string; error: string; detail?: string; key?: string };

export type TemplateView = {
  template: { id: string; slug: string; name: string } | null;
  state: 'none' | 'running' | 'applied' | 'failed';
  step?: 'check' | 'fetch' | 'generate' | 'setup' | 'commit';
  sha?: string;
  failure?: Failure;
  setupFailed?: { command: string; tail: string };
  protectedPaths: string[];
};

export type Suggestion = { templateId: string; name: string; reason: string; title: string };

export type ApplyResult = { ok: true } | ({ ok: false } & Failure);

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

/** Once per page load; a failed request gives [] and is not kept. */
export function loadCatalog(): Promise<CatalogEntry[]> {
  catalog ??= request('GET', '/api/templates').then(({ ok, body }) => {
    if (!ok) {
      catalog = undefined;
    }

    return ok ? (body?.templates ?? []) : [];
  });

  return catalog;
}

/** Clears the mark of a template that is not coming: the chat must not keep waiting for it. */
function release(id: string) {
  const open = currentProject.get();

  if (open?.id === id && open.templateId && !open.templateSha) {
    currentProject.set({ ...open, templateId: null });
  }
}

/** Brings the open project and its workspace up to what a finished view says. */
async function conclude(view: TemplateView) {
  const open = currentProject.get()!;

  if (view.state !== 'applied') {
    // The server has released the claim.
    release(open.id);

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

/** The project whose start is in flight: until the server has the claim, a view would say `none`. */
let starting: string | undefined;

function stopPolls() {
  polls++;
  following = Promise.resolve(null);
}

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
  if (!id || id === starting || (shown?.projectId === id && shown.view.state === 'failed')) {
    return;
  }

  await follow(id);
}

let last: { input: ApplyInput; projectId: string | undefined } | undefined;

const thrown = (error: unknown): Failure => {
  const { code, message } = error as Error & { code?: string };

  return { code: code ?? 'other', error: message };
};

/** Opens the sandbox and posts init: why it was refused, or what is already known of the job (to be followed). */
async function start(
  id: string,
  init: Omit<ApplyInput, 'projectName'> & { projectName?: string },
): Promise<{ view?: TemplateView; refused?: Failure }> {
  const left = () => currentProject.get()?.id !== id;
  const gone = { refused: { code: 'left', error: '' } };

  try {
    await (await runtime).remote!.sandboxId();
  } catch (error) {
    return { refused: thrown(error) };
  }

  if (left()) {
    return gone;
  }

  templateState.set(null);

  const res = await request('POST', url(id), { op: 'init', ...init });

  if (left()) {
    return gone;
  }

  if (res.ok) {
    return { view: res.body };
  }

  const { error, code, detail, key } = res.body;

  // Without a code the answer may be lost while the job runs: the server's view decides.
  if (!code) {
    const check = await request('GET', url(id));

    if (left()) {
      return gone;
    }

    if (!check.ok) {
      return {};
    }

    if (check.body?.state && check.body.state !== 'none') {
      return { view: check.body };
    }
  }

  const refused: Failure = { code: code ?? 'other', error, ...(detail ? { detail } : {}), ...(key ? { key } : {}) };
  templateState.set({ projectId: id, view: { template: null, state: 'failed', failure: refused, protectedPaths: [] } });

  return { refused };
}

async function apply(input: ApplyInput): Promise<ApplyResult> {
  const run = { input, projectId: currentProject.get()?.id };
  last = run;

  const { projectName, ...init } = input;

  try {
    // Before the project is created: a WebContainer page must not leave an empty one behind.
    if (!(await runtime).remote) {
      return failed('webcontainer', t('template.fail.webcontainer'));
    }

    if (!currentProject.get()) {
      const created = await createProject(projectName);
      run.projectId = (await enterProject(created.id)).id;
    }
  } catch (error) {
    return { ok: false, ...thrown(error) };
  }

  const open = currentProject.get();

  if (!open || open.id !== run.projectId) {
    return failed('left');
  }

  if (!holdsLease()) {
    return failed('not-held');
  }

  const { id } = open;
  stopPolls();
  starting = id;

  // Already now, so that `sendBlock` covers the start, which can take many seconds.
  if (!open.templateSha) {
    currentProject.set({ ...open, templateId: input.templateId });
  }

  const { view: known, refused } = await start(id, { ...init, projectName: projectName || undefined }).finally(
    () => (starting = undefined),
  );

  if (refused) {
    release(id);

    return { ok: false, ...refused };
  }

  if (known?.state) {
    templateState.set({ projectId: id, view: known });
  }

  let view: TemplateView | null;

  if (known?.state && known.state !== 'running') {
    await conclude(known);
    view = known;
  } else {
    view = await follow(id);
  }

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

export async function applyTemplate(input: ApplyInput): Promise<ApplyResult> {
  const result = await apply(input);
  const open = currentProject.get();

  // A failure before the POST, a timeout or a lost job leaves no failed view; the open project must still show it.
  if (!result.ok && result.code !== 'left' && open) {
    const shown = templateState.get()?.view;

    if (shown?.state !== 'failed' || shown.failure?.code !== result.code) {
      const { ok, ...failure } = result;
      templateState.set({ projectId: open.id, view: { template: null, state: 'failed', failure, protectedPaths: [] } });
    }
  }

  return result;
}

/** The last `applyTemplate` (or, after a reload, the kept failure) again, emptying the workspace of its own project. */
export async function retryTemplate(): Promise<ApplyResult> {
  const open = currentProject.get();

  if (last && last.projectId === open?.id) {
    return applyTemplate({ ...last.input, replace: true });
  }

  const shown = templateState.get();

  if (open && shown?.projectId === open.id && shown.view.state === 'failed' && shown.view.template) {
    // No typed name is left after a reload: the server takes the project's own.
    return applyTemplate({ templateId: shown.view.template.id, projectName: '', replace: true });
  }

  return failed('left');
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
