import type { FileMap } from './files';

// Entry points worth opening first, most specific first. Matched against the path relative to the project root.
const PREFERRED_FILES = [
  'src/App.tsx',
  'src/App.jsx',
  'src/app.tsx',
  'src/App.vue',
  'src/App.svelte',
  'app/page.tsx',
  'app/routes/_index.tsx',
  'src/main.tsx',
  'src/main.ts',
  'src/index.tsx',
  'src/index.ts',
  'src/main.jsx',
  'src/index.js',
  'index.html',
  'main.py',
  'app.py',
  'README.md',
];

const isHiddenOrLock = (relativePath: string) =>
  relativePath.split('/').some((part) => part.startsWith('.')) ||
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(relativePath);

/**
 * Picks the file the editor should open when a project loads: a known entry point if there is one,
 * otherwise the first visible source file, so a project never opens on `.gitignore` or a lockfile.
 */
export function pickInitialFile(files: FileMap, workDir: string): string | undefined {
  const filePaths = Object.entries(files)
    .filter(([, dirent]) => dirent?.type === 'file')
    .map(([path]) => path);

  const relative = (path: string) => (path.startsWith(`${workDir}/`) ? path.slice(workDir.length + 1) : path);

  for (const preferred of PREFERRED_FILES) {
    const match = filePaths.find((path) => relative(path) === preferred);

    if (match) {
      return match;
    }
  }

  return filePaths.find((path) => !isHiddenOrLock(relative(path))) ?? filePaths[0];
}
