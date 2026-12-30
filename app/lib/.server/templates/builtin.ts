import type { TemplateManifest } from '~/lib/common/template-manifest';

export const BUILTIN_SHA = 'builtin-2';

export const BUILTIN_TEMPLATES: {
  slug: string;
  name: string;
  description: string;
  stackTags: string[];
  manifest: TemplateManifest;
}[] = [
  {
    slug: 'dotnet-react',
    name: 'Internal .NET + React app',
    description: 'Backend .NET 10 (Clean Architecture) with a React web app, from Microo-Template',
    stackTags: ['dotnet', 'react'],
    manifest: {
      version: 1,
      name: 'Internal .NET + React app',
      whenToUse: 'Internal apps with forms, tables, approvals and reports',
      variables: [{ key: 'APP_NAME', label: 'App name', pattern: '^[A-Z][A-Za-z0-9]*(\\.[A-Z][A-Za-z0-9]*)*$' }],
      variableFiles: [],
      generator: { command: 'dotnet new microo-api -n {{APP_NAME}} -o . --rakit', requires: ['dotnet', 'node'] },
      setup: ['dotnet restore'],
      protectedPaths: [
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
        'src/05.Web/package.json',
        'src/05.Web/package-lock.json',
        'src/05.Web/vite.config.ts',
        'src/05.Web/eslint.config.js',
        'src/05.Web/tsconfig.json',
        'src/05.Web/tsconfig.node.json',
        'src/05.Web/.npmrc',
        'src/05.Web/openapi.json',
        'src/05.Web/src/api/schema.d.ts',
      ],
    },
  },
];
