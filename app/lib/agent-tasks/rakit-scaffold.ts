import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

/*
 * No run.json: the runtime rejects one without processes, so it is written with the chat's help.
 * The overview is last: it hides the offer, so a failure before it leaves the button to retry with.
 */
export const RAKIT_FILES: Record<'.rakit/overview.md' | '.rakit/gates.json' | '.rakit/rules.md', string> = {
  '.rakit/gates.json': '{"version":1,"gates":[]}\n',
  '.rakit/rules.md': `# Project rules

Write the rules to follow when changing the code: language, folder layout, naming and tests.
`,
  '.rakit/overview.md': `# App overview

Write what this app is for and who uses it.

## Architecture

Write its main parts and how they relate.

## Modules

Write each important module or folder and what it does.

## How to run

Write what needs to be set up and the commands to run it.
The file .rakit/run.json is written with help from the chat when the app is first run.
`,
};

/** Creates the files that do not exist yet; returns the paths it created. Never overwrites. */
export async function scaffoldRakit(): Promise<string[]> {
  // Right after a clone the tree may still be loading: a file not listed yet must not be taken for a missing one.
  await workbenchStore.loadTree();

  const created: string[] = [];

  for (const [path, content] of Object.entries(RAKIT_FILES)) {
    if (!workbenchStore.files.get()[`${WORK_DIR}/${path}`]) {
      await workbenchStore.createFile(`${WORK_DIR}/${path}`, content);
      created.push(path);
    }
  }

  return created;
}
