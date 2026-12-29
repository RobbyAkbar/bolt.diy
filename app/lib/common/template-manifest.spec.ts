import { describe, expect, it } from 'vitest';
import {
  EMPTY_MANIFEST,
  MANIFEST_LIMITS,
  deriveAppName,
  generatorArgv,
  parseTemplateManifest,
  resolveVariables,
} from './template-manifest';

const BASELINE = String.raw`{ "version": 1, "name": "Aplikasi internal .NET + React",
  "whenToUse": "Aplikasi internal dengan form, tabel, persetujuan, dan laporan",
  "variables": [{ "key": "APP_NAME", "label": "Nama aplikasi", "pattern": "^[A-Z][A-Za-z0-9]*(\\.[A-Z][A-Za-z0-9]*)*$" }],
  "generator": { "command": "dotnet new microo-api -n {{APP_NAME}} -o . --rakit", "requires": ["dotnet"] },
  "setup": ["dotnet restore"],
  "protectedPaths": [".rakit/gates.json", ".rakit/gates.env", ".rakit/run.json", ".rakit/rules.md", "coverage.config", "packages/**", "eng/**", "src/04.WebApi/Program.cs", "**/*.csproj",
    "Directory.*.props", "nuget.config", ".npmrc", "Dockerfile", ".gitlab-ci.yml", "azure-pipelines.yml",
    "tests/Architecture.Tests/**", "tests/**/Platform*"] }`;

const PARENT = `{ "version": 1, "name": "Web internal .NET + Vue", "whenToUse": "Aplikasi internal dengan form, tabel, dan approval",
  "variables": [{ "key": "APP_NAME", "label": "Nama aplikasi", "default": "" }],
  "variableFiles": ["README.md", "src/appsettings.json"],
  "setup": ["dotnet restore"], "protectedPaths": ["ci/**", "src/Auth/**", ".rakit/gates.json"] }`;

function parse(text: string) {
  const result = parseTemplateManifest(text);

  if (!result.ok) {
    throw new Error(result.error);
  }

  return result.manifest;
}

const APP_NAME = { key: 'APP_NAME', label: 'Name' };

describe('parseTemplateManifest', () => {
  it('parses the baseline design manifest', () => {
    const manifest = parse(BASELINE);

    expect(manifest.generator?.requires).toEqual(['dotnet']);
    expect(manifest.protectedPaths).toHaveLength(17);
  });

  it('parses a manifest without a generator', () => {
    expect(parse(PARENT).generator).toBeUndefined();
  });

  it('defaults the missing arrays', () => {
    expect(parse('{"version":1}')).toEqual(EMPTY_MANIFEST);
  });

  it.each([
    ['version 2', { version: 2 }],
    ['a parent segment', { version: 1, variableFiles: ['../x'] }],
    ['an absolute path', { version: 1, protectedPaths: ['/etc'] }],
    ['a duplicate key', { version: 1, variables: [APP_NAME, APP_NAME] }],
    ['a broken pattern', { version: 1, variables: [{ ...APP_NAME, pattern: '(' }] }],
    ['an unknown toolchain', { version: 1, generator: { command: 'x', requires: ['rust'] } }],
    ['an undeclared placeholder', { version: 1, generator: { command: 'x {{MISSING}}' } }],
    ['a control character', { version: 1, setup: ['a\nb'] }],
  ])('refuses %s', (_name, manifest) => {
    expect(parseTemplateManifest(JSON.stringify(manifest))).toEqual({ ok: false, error: expect.any(String) });
  });

  it.each(['{', '[]', 'null', `{"version":1,"x":"${'é'.repeat(MANIFEST_LIMITS.BYTES / 2)}"}`])(
    'refuses bad or oversized text',
    (text) => {
      expect(parseTemplateManifest(text).ok).toBe(false);
    },
  );
});

describe('deriveAppName', () => {
  it.each([
    ['Cuti karyawan', 'CutiKaryawan'],
    ['  café 2 go! ', 'Cafe2Go'],
    ['2024 laporan', 'App2024Laporan'],
    ['日本', 'App'],
  ])('%s → %s', (title, expected) => {
    expect(deriveAppName(title)).toBe(expected);
  });
});

describe('resolveVariables', () => {
  const manifest = parse(BASELINE);

  it('derives APP_NAME from the project name', () => {
    expect(resolveVariables(manifest, undefined, 'Cuti karyawan')).toEqual({
      ok: true,
      values: { APP_NAME: 'CutiKaryawan' },
    });
  });

  it('takes a given value and ignores undeclared keys', () => {
    expect(resolveVariables(manifest, { APP_NAME: 'Hr.Cuti', OTHER: 'x' }, 'x')).toEqual({
      ok: true,
      values: { APP_NAME: 'Hr.Cuti' },
    });
  });

  it.each(['--force', 'cuti', 'A B', 'A\nB', 'A'.repeat(201)])('refuses %j', (value) => {
    expect(resolveVariables(manifest, { APP_NAME: value }, 'x')).toEqual({ ok: false, key: 'APP_NAME' });
  });
});

describe('generatorArgv', () => {
  it('splits the command and fills placeholders', () => {
    expect(generatorArgv('dotnet new microo-api -n {{APP_NAME}} -o . --rakit', { APP_NAME: 'CutiKaryawan' })).toEqual([
      'dotnet',
      'new',
      'microo-api',
      '-n',
      'CutiKaryawan',
      '-o',
      '.',
      '--rakit',
    ]);
  });

  it('expands in one pass, also inside a token', () => {
    expect(generatorArgv('x {{A}}', { A: '{{B}}', B: 'no' })).toEqual(['x', '{{B}}']);
    expect(generatorArgv('x pre-{{A}}', { A: 'v' })).toEqual(['x', 'pre-v']);
  });
});
