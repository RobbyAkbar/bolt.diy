/**
 * Dedicated Vitest configuration.
 *
 * Lives apart from vite.config.ts so the test runner does not load the
 * application build (Cloudflare plugin, React Router plugin, UnoCSS, the
 * browser-polyfill transform). Those are guarded by `config.mode !== 'test'`
 * today, which works, but couples the test environment to the build graph — a
 * new plugin added for the app can change how tests run.
 *
 * Two projects, because one environment cannot fit this suite:
 *
 * - **node** — pure logic: diffing, path handling, parsers, schema validation,
 *   security helpers, the server-side API modules. No DOM is constructed, which
 *   is both faster and a real assertion: if one of these tests reaches for
 *   `window`, it now fails instead of silently passing under jsdom.
 * - **dom** — anything rendering React or touching `localStorage`,
 *   `window.history`, `indexedDB` or the Worker API.
 *
 * Assignment is explicit, so adding a test
 * never silently changes its environment. `DOM_TESTS` below is the complete
 * list of files that genuinely need a DOM; everything else runs in node. If a
 * node test starts failing on a missing global, that is the signal to move it
 * into DOM_TESTS rather than to widen the node setup.
 */

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Tests that need a DOM.
 *
 * Every entry was verified to fail under `environment: 'node'`, either because
 * it renders with Testing Library or because it reads `window`,
 * `document`, `localStorage`, `indexedDB`, or constructs a Worker.
 */
const DOM_TESTS = [
  // React rendering
  'app/routes.spec.tsx',
  'app/components/chat/Artifact.spec.tsx',
  'app/components/chat/BaseChat.spec.tsx',
  'app/components/deploy/DeployButton.spec.tsx',
  'app/routes/git.spec.tsx',
  'app/components/admin/templates/TemplatesPage.spec.tsx',
  'app/components/@settings/tabs/connectors/ConnectorsTab.spec.tsx',
  'app/components/chat/Chat.spec.tsx',
  'app/components/chat/RequirementsSummaryCard.spec.tsx',
  'app/components/chat/RuntimeToggle.spec.tsx',
  'app/components/chat/TemplateCatalog.spec.tsx',
  'app/components/chat/TemplateConfirm.spec.tsx',
  'app/components/chat/TemplateProgress.spec.tsx',
  'app/components/chat/ToolApprovalTray.preview.spec.tsx',
  'app/lib/agent-tasks/useAgentTasks.spec.tsx',
  'app/components/workbench/requirements/RequirementsPanel.spec.tsx',
  'app/components/workbench/history/HistoryPanel.spec.tsx',
  'app/components/workbench/history/RepoSection.spec.tsx',
  'app/components/workbench/history/RepoAi.spec.tsx',
  'app/components/admin/git/GitHostsPage.spec.tsx',
  'app/components/repos/ReposPage.spec.tsx',
  'app/components/admin/llm/LlmPolicyPage.spec.tsx',
  'app/components/admin/network/EgressPage.spec.tsx',
  'app/components/admin/rules/RulesPage.spec.tsx',
  'app/components/chat/ImportZipButton.spec.tsx',
  'app/components/chat/APIKeyManager.spec.tsx',
  'app/components/onboarding/FirstRunOnboarding.spec.tsx',
  'app/components/workbench/FileTree.spec.tsx',
  'app/components/workbench/RunControls.spec.tsx',
  'app/components/workbench/terminal/RunLogTerminal.spec.tsx',
  'app/components/workbench/terminal/useRunLogTarget.spec.tsx',
  'app/components/workbench/WorkbenchReopenButton.spec.tsx',
  'app/components/header/Header.spec.tsx',
  'app/components/sidebar/ProjectList.spec.tsx',
  'app/components/sidebar/Menu.spec.tsx',
  'app/components/sidebar/MembersDialog.spec.tsx',
  'app/components/project/WorkspaceRibbon.spec.tsx',
  'app/components/ui/Select.spec.tsx',
  'app/lib/persistence/ChatDescription.spec.tsx',
  'app/lib/hooks/useMessageParser.spec.ts',
  'app/lib/hooks/useDataOperations.spec.ts',
  'app/lib/hooks/usePromptEnhancer.spec.ts',
  'app/lib/requirements/useRequirementsCard.spec.tsx',
  'app/lib/persistence/useChatHistory.spec.tsx',
  'app/lib/persistence/migrateSettingsToServer.spec.ts',

  // Browser storage / globals
  'app/lib/api/cookies.spec.ts',
  'app/lib/persistence/chatCache.spec.ts',
  'app/lib/services/importExportService.spec.ts',
  'app/lib/stores/mcp.spec.ts',
  'app/lib/stores/previews.spec.ts',
  'app/lib/stores/session.spec.ts',
  'app/lib/stores/project.spec.ts',
  'app/lib/i18n/i18n.spec.ts',
  'app/lib/stores/userSettings.spec.ts',

  /*
   * tests/ — every suite here is UI-facing.
   *
   * Listed file by file rather than as `tests/unit/**` etc. An earlier version
   * used directory globs, and they were silently dropped: the `dom` project's
   * `include` needs concrete paths, and a `**` pattern that matches nothing
   * fails open. That quietly cut 11 files and 116 tests from the run while the
   * suite still reported green. `tests/setup-dom.spec.ts` checks the discovered
   * files against the source inventory.
   */
  'tests/integration/layout-stability.test.tsx',
  'tests/integration/performance-monitoring.test.ts',
  'tests/performance/chat-input.perf.test.ts',
  'tests/performance/core-journeys.perf.test.tsx',
  'tests/performance/streaming-performance.perf.test.tsx',
  'tests/performance/syntax-highlighting.perf.test.ts',
  'tests/unit/frame-rate-monitor.test.ts',
  'tests/unit/performance-monitor.test.ts',
  'tests/unit/starter-template-import.test.tsx',
  'tests/unit/StaticComposer.test.tsx',
  'tests/unit/syntax-highlighter-client.test.ts',
];

/** Shared excludes for build output and suites owned by other runners. */
const EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/cypress/**',
  '**/.{idea,git,cache,output,temp}/**',
  '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*',
  '**/tests/preview/**', // Exclude preview tests that require Playwright
  '**/tests/e2e/**', // Exclude e2e tests that require Playwright
  'services/**', // top-level standalone packages run their own vitest
];

const SHARED = {
  globals: true,
  setupFiles: ['./tests/setup-base.ts'],
  exclude: EXCLUDE,
  define: {
    'import.meta.hot': 'undefined',
  },
};

const ALIAS = { '~': fileURLToPath(new URL('./app', import.meta.url)) };

export const NODE_PROJECT = {
  ...SHARED,
  name: 'node',
  environment: 'node',
  include: [
    '**/*.{test,spec}.{ts,tsx,js,jsx}',
    '**/tests/unit/**/*.{test,spec}.{ts,tsx,js,jsx}',
    '**/tests/integration/**/*.{test,spec}.{ts,tsx,js,jsx}',
    '**/tests/performance/**/*.perf.test.{ts,tsx,js,jsx}',
  ],

  /*
   * Invert the DOM list. Vitest's `exclude` wins over `include`, so subtracting
   * here is what keeps `DOM_TESTS` out of this project.
   *
   * `.tsx` files are still included: several are pure-logic tests that only
   * happen to use JSX syntax, and forcing them into jsdom for the extension
   * alone would preserve the status quo this config exists to fix.
   */
  exclude: [...EXCLUDE, ...DOM_TESTS],
  benchmark: {
    include: ['**/*.bench.{ts,tsx,js,jsx}', '**/tests/performance/**/*.bench.{ts,tsx,js,jsx}'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
};

export const DOM_PROJECT = {
  ...SHARED,
  name: 'dom',
  environment: 'jsdom',
  setupFiles: ['./tests/setup-base.ts', './tests/setup-dom.ts'],
  include: DOM_TESTS,
  exclude: EXCLUDE,
};

export default defineConfig({
  test: {
    projects: [
      { resolve: { alias: ALIAS }, test: NODE_PROJECT },
      { resolve: { alias: ALIAS }, test: DOM_PROJECT },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'tests/', '**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', '**/types.ts', '**/*.d.ts'],
    },
  },
});
