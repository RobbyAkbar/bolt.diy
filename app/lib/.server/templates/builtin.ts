import type { TemplateManifest } from '~/lib/common/template-manifest';

export const BUILTIN_SHA = 'builtin-1';

export const BUILTIN_TEMPLATES: {
  slug: string;
  name: string;
  description: string;
  stackTags: string[];
  manifest: TemplateManifest;
}[] = [
  {
    slug: 'dotnet-react',
    name: 'Aplikasi internal .NET + React',
    description: 'Backend .NET 10 (Clean Architecture) dari Microo-Template',
    stackTags: ['dotnet', 'react'],
    manifest: {
      version: 1,
      name: 'Aplikasi internal .NET + React',
      whenToUse: 'Aplikasi internal dengan form, tabel, persetujuan, dan laporan',
      variables: [{ key: 'APP_NAME', label: 'Nama aplikasi', pattern: '^[A-Z][A-Za-z0-9]*(\\.[A-Z][A-Za-z0-9]*)*$' }],
      variableFiles: [],
      generator: { command: 'dotnet new microo-api -n {{APP_NAME}} -o . --rakit', requires: ['dotnet'] },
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
      ],
    },
  },
];
