import { describe, expect, it } from 'vitest';
import { excludedPaths, isExcluded, parseDockerignore } from '../src/dockerignore.js';

const rules = (text: string) => parseDockerignore(text);

describe('.dockerignore matching (Docker semantics)', () => {
  it('anchors patterns at the context root and excludes a matched directory with its contents', () => {
    const r = rules('tests/\ndocs\n');

    expect(isExcluded(r, 'tests')).toBe(true);
    expect(isExcluded(r, 'tests/Unit/bin/a.dll')).toBe(true);
    expect(isExcluded(r, 'docs/x.md')).toBe(true);
    expect(isExcluded(r, 'src/tests/a.cs')).toBe(false);
  });

  it('supports *, ? and ** like Docker', () => {
    const r = rules('**/bin/\n**/obj\n*.log\ndocker-compose*.yml\nfile?.txt\n');

    expect(isExcluded(r, 'bin')).toBe(true);
    expect(isExcluded(r, 'src/04.WebApi/bin/Debug/x.dll')).toBe(true);
    expect(isExcluded(r, 'src/a/obj/project.assets.json')).toBe(true);
    expect(isExcluded(r, 'app.log')).toBe(true);
    expect(isExcluded(r, 'logs/app.log')).toBe(false); // `*` does not cross `/`
    expect(isExcluded(r, 'docker-compose.prod.yml')).toBe(true);
    expect(isExcluded(r, 'file1.txt')).toBe(true);
    expect(isExcluded(r, 'file10.txt')).toBe(false);
  });

  it('lets a later ! rule re-include, and ignores comments, blanks and leading slashes', () => {
    const r = rules('# build output\n\n/*.md\n!README.md\n');

    expect(isExcluded(r, 'NOTES.md')).toBe(true);
    expect(isExcluded(r, 'README.md')).toBe(false);
  });

  it('never excludes the Dockerfile or .dockerignore', () => {
    const r = rules('*\n');

    expect(isExcluded(r, 'Dockerfile')).toBe(false);
    expect(isExcluded(r, '.dockerignore')).toBe(false);
    expect(isExcluded(r, 'src/a.cs')).toBe(true);
  });
});

describe('excludedPaths', () => {
  const tree = [
    { path: 'src', dir: true },
    { path: 'src/a.cs', dir: false },
    { path: 'src/bin', dir: true },
    { path: 'src/bin/a.dll', dir: false },
    { path: 'tests', dir: true },
    { path: 'tests/t.cs', dir: false },
    { path: 'README.md', dir: false },
    { path: 'NOTES.md', dir: false },
  ];

  it('lists only the top-most excluded directory when nothing is re-included', () => {
    expect(excludedPaths(rules('**/bin/\ntests/\n'), tree)).toEqual(['src/bin', 'tests']);
  });

  it('lists files one by one when a ! rule could re-include something inside a directory', () => {
    expect(excludedPaths(rules('*.md\n!README.md\ntests/\n!tests/keep.cs\n'), tree)).toEqual([
      'tests/t.cs',
      'NOTES.md',
    ]);
  });
});
