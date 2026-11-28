import { readFileSync } from 'node:fs';
import fg from 'fast-glob';
import { expect, it } from 'vitest';

// Everything else must go through `~/lib/runtime-adapter`, so a remote runtime can replace WebContainer.
const ALLOWED = [
  'app/lib/webcontainer/', // boot + auth (WebContainer only)
  'app/lib/runtime-adapter/webcontainer.ts',
  'app/lib/runtime-adapter/index.ts',
  'app/lib/performance/webcontainer-optimizer.ts', // preboot
  'app/routes/webcontainer.', // WebContainer connect & preview routes
];

const VENDOR_IMPORT = /from\s+['"](@webcontainer\/api|~\/lib\/webcontainer)['"]/;

it('only the adapter talks to @webcontainer/api', () => {
  const files = fg.sync('app/**/*.{ts,tsx}', { ignore: ['**/*.spec.*', '**/*.test.*'] });

  const offenders = files.filter(
    (file) => !ALLOWED.some((prefix) => file.startsWith(prefix)) && VENDOR_IMPORT.test(readFileSync(file, 'utf8')),
  );

  expect(files.length).toBeGreaterThan(100);
  expect(offenders).toEqual([]);
});
