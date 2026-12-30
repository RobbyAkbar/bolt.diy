import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { templateState } from './client';
import { assertNotProtected, matchesProtected, protectedBlock } from './protected';
import { BUILTIN_TEMPLATES } from '~/lib/.server/templates/builtin';
import { currentProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';

vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');
  return { workbenchStore: { files: atom({}) } };
});

const PATTERNS = [
  '.rakit/gates.json',
  '.rakit/gates.env',
  '.rakit/run.json',
  '.rakit/rules.md',
  'coverage.config',
  'packages/**',
  'eng/**',
  'src/04.WebApi/Program.cs',
  '**/*.csproj',
  'Directory.*.props',
  'nuget.config',
  '.npmrc',
  'Dockerfile',
  '.gitlab-ci.yml',
  'azure-pipelines.yml',
  'tests/Architecture.Tests/**',
  'tests/**/Platform*',
];

const refusal = (path: string) =>
  `This part is managed by the IT team and cannot be changed from here: ${path}. Use "Ask IT for help" if it needs to change.`;

function open(role: Me['role'], held = true, state: 'applied' | 'running' = 'applied') {
  sessionStore.set({ status: 'ready', me: { userId: 'u', role } as Me });
  currentProject.set({ id: 'p1', held } as never);
  templateState.set({ projectId: 'p1', view: { template: null, state, protectedPaths: PATTERNS } });
}

beforeEach(() => {
  workbenchStore.files.set({
    '/home/project/src': { type: 'folder' },
    '/home/project/src/04.WebApi/Program.cs': { type: 'file', content: '', isBinary: false },
    '/home/project/docs/a.md': { type: 'file', content: '', isBinary: false },
  });
});

afterEach(() => {
  currentProject.set(undefined);
  templateState.set(null);
  sessionStore.set({ status: 'loading', me: null });
});

describe('built-in .NET template', () => {
  const { manifest } = BUILTIN_TEMPLATES[0];

  it.each([
    'package.json',
    'package-lock.json',
    'vite.config.ts',
    'eslint.config.js',
    'tsconfig.json',
    'tsconfig.node.json',
    '.npmrc',
    'openapi.json',
    'src/api/schema.d.ts',
  ])('protects src/05.Web/%s from the write tools', (file) => {
    expect(matchesProtected(`src/05.Web/${file}`, manifest.protectedPaths)).toBe(true);
  });

  it('leaves the pages editable and asks for Node too', () => {
    expect(matchesProtected('src/05.Web/src/App.tsx', manifest.protectedPaths)).toBe(false);
    expect(manifest.generator?.requires).toEqual(['dotnet', 'node']);
  });
});

describe('matchesProtected', () => {
  it.each([
    'packages/Microo.BuildingBlocks.Contracts.1.0.0.nupkg',
    'eng/gates.sh',
    'src/04.WebApi/Program.cs',
    'src/01.Domain/Domain.csproj',
    'Directory.Build.props',
    'tests/Architecture.Tests/LayerTests.cs',
    'tests/Integration/PlatformFixture.cs',
    '.rakit/gates.json',
    'Dockerfile',
  ])('protects %s', (path) => {
    expect(matchesProtected(path, PATTERNS)).toBe(true);
  });

  it.each([
    'src/02.Application/TodoItems/CreateTodoItem.cs',
    'README.md',
    '.rakit/requirements.json',
    'src/04.WebApi/Programs.cs',
  ])('leaves %s', (path) => {
    expect(matchesProtected(path, PATTERNS)).toBe(false);
  });

  it('matches a file and the folder itself for dir/**', () => {
    expect(matchesProtected('ci/build.yml', ['ci/**', 'src/Auth/**'])).toBe(true);
    expect(matchesProtected('ci/', ['ci/**', 'src/Auth/**'])).toBe(true);
  });
});

describe('protectedBlock', () => {
  it.each([
    ['eng/gates.sh', 'eng/gates.sh'],
    ['./eng/gates.sh', 'eng/gates.sh'],
    ['/home/project/eng/gates.sh', 'eng/gates.sh'],
    ['/home/project//eng//gates.sh', 'eng/gates.sh'],
    ['eng/new.sh', 'eng/new.sh'],
  ])('refuses %s for business', (input, shown) => {
    open('business');
    expect(protectedBlock(input)).toBe(refusal(shown));
    expect(() => assertNotProtected(input)).toThrow(refusal(shown));
  });

  it('refuses a folder that holds a protected file, and the project root', () => {
    open('business');
    expect(protectedBlock('src', true)).toBe(refusal('src'));
    expect(protectedBlock('/home/project/src/', true)).toBe(refusal('src'));
    expect(protectedBlock('/home/project', true)).not.toBeNull();
    expect(protectedBlock('docs', true)).toBeNull();
  });

  it('allows other files and paths outside the project', () => {
    open('business');
    expect(protectedBlock('README.md')).toBeNull();
    expect(protectedBlock('../eng/gates.sh')).toBeNull();
    expect(protectedBlock('/etc/Dockerfile')).toBeNull();
  });

  it.each(['developer', 'admin'] as const)('never blocks %s', (role) => {
    open(role);
    expect(protectedBlock('eng/gates.sh')).toBeNull();
    expect(protectedBlock('src', true)).toBeNull();
  });

  it('does not block without the lease or before the template is applied', () => {
    open('business', false);
    expect(protectedBlock('eng/gates.sh')).toBeNull();
    open('business', true, 'running');
    expect(protectedBlock('eng/gates.sh')).toBeNull();
  });
});
