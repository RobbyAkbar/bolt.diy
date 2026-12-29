/** The company-template question in front of a business user's first build message. */
import { atom } from 'nanostores';
import { toast } from 'react-toastify';
import { applyTemplate, loadCatalog, suggestTemplate, type CatalogEntry, type Suggestion } from './client';
import { failureText } from '~/components/chat/TemplateProgress';
import { readRequirements } from '~/lib/requirements/client';
import { currentProject } from '~/lib/stores/project';
import { sessionStore } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

export type TemplateAsk = {
  text: string;
  catalog: CatalogEntry[];
  suggestion: Suggestion | null;
  resolve: (answer: { templateId: string; projectName: string } | null) => void;
};

/** TemplateConfirm renders it and calls `resolve`. */
export const templateAsk = atom<TemplateAsk | null>(null);

/** The suggestion is being asked for; TemplateConfirm says so until the question is there. */
export const templateChoosing = atom(false);

const RAKIT_DIR = `${WORK_DIR}/.rakit`;

/** The server refuses a longer text. */
const TEXT_CHARS = 6_000;

function needsTemplate(): boolean {
  const project = currentProject.get();

  if (!project) {
    return true;
  }

  const files = workbenchStore.files.get();

  return (
    project.templateId == null &&
    !project.repoPath &&
    Object.keys(files).every((path) => !files[path] || path === RAKIT_DIR || path.startsWith(`${RAKIT_DIR}/`))
  );
}

function suggestionText(messageText: string): string {
  const { doc } = readRequirements(workbenchStore.files.get());
  const titles = doc ? ['', 'Requirements:', ...doc.items.map((item) => item.title)] : [];

  return [messageText, ...titles].join('\n').slice(0, TEXT_CHARS);
}

async function ask(messageText: string): Promise<'proceed' | 'stop'> {
  const id = currentProject.get()?.id;
  const catalog = await loadCatalog();

  if (!catalog.length) {
    return 'proceed';
  }

  templateChoosing.set(true);

  const { suggestion } = await suggestTemplate(suggestionText(messageText)).finally(() => templateChoosing.set(false));

  if (currentProject.get()?.id !== id) {
    return 'stop';
  }

  let unlisten: (() => void) | undefined;

  const answer = await new Promise<Parameters<TemplateAsk['resolve']>[0]>((resolve) => {
    // An answer given after another project opened would land in that project.
    unlisten = currentProject.listen((project) => project?.id !== id && resolve(null));
    templateAsk.set({ text: messageText, catalog, suggestion, resolve });
  });

  unlisten?.();
  templateAsk.set(null);

  if (!answer) {
    return 'stop';
  }

  const result = await applyTemplate(answer);

  if (result.ok) {
    return 'proceed';
  }

  // With a project open, TemplateProgress shows it.
  if (result.code !== 'left' && !currentProject.get()) {
    toast.error(failureText(result));
  }

  return 'stop';
}

let asking = false;

/** Before a build message goes out. 'stop' = do not send (the user cancelled, or the template could not be applied). */
export async function templateGate(messageText: string): Promise<'proceed' | 'stop'> {
  if (sessionStore.get().me?.role !== 'business' || !needsTemplate()) {
    return 'proceed';
  }

  // One question at a time: a second Enter must not replace the card or send twice.
  if (asking) {
    return 'stop';
  }

  asking = true;

  return ask(messageText).finally(() => (asking = false));
}
