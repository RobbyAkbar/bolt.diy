import { posix } from 'node:path';

/*
 * `.dockerignore` with Docker's semantics (moby/patternmatcher): patterns are relative to the context root, `*` and `?`
 * stay within one path segment, `**` spans any number of them, a path is excluded when it or a parent directory
 * matches, and the last matching rule wins (`!` re-includes). Applied before the context leaves the sandbox, so
 * excluded build output never counts against the upload limit.
 */

export type IgnoreRule = { negate: boolean; regex: RegExp };

const ALWAYS_SENT = new Set(['Dockerfile', '.dockerignore']);

function toRegex(pattern: string): RegExp {
  let source = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === '*' && pattern[i + 1] === '*') {
      i++;

      if (pattern[i + 1] === '/') {
        i++;
        source += '(?:.*/)?';
      } else {
        source += '.*';
      }
    } else if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else if (ch === '\\' && i + 1 < pattern.length) {
      source += pattern[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }

  return new RegExp(`^${source}$`);
}

export function parseDockerignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];

  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();

    if (!line || line.startsWith('#')) {
      continue;
    }

    const negate = line.startsWith('!');
    line = posix
      .normalize(negate ? line.slice(1).trim() : line)
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');

    if (line && line !== '.') {
      rules.push({ negate, regex: toRegex(line) });
    }
  }

  return rules;
}

/** `path` is relative to the project root, without a leading `./`. */
export function isExcluded(rules: IgnoreRule[], path: string): boolean {
  if (ALWAYS_SENT.has(path)) {
    return false;
  }

  const parts = path.split('/');
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/'));

  let excluded = false;

  for (const rule of rules) {
    if (candidates.some((candidate) => rule.regex.test(candidate))) {
      excluded = !rule.negate;
    }
  }

  return excluded;
}

/**
 * The paths to leave out of the context, given the project's entries in pre-order (parents before their contents,
 * as `find` lists them). Without `!` rules a whole directory is left out at once; with them only files are listed,
 * because a re-included file may sit inside an excluded directory.
 */
export function excludedPaths(rules: IgnoreRule[], entries: { path: string; dir: boolean }[]): string[] {
  if (rules.some((rule) => rule.negate)) {
    return entries.filter((e) => !e.dir && isExcluded(rules, e.path)).map((e) => e.path);
  }

  const out: string[] = [];

  let skipped: string | undefined;

  for (const entry of entries) {
    if (skipped !== undefined && entry.path.startsWith(`${skipped}/`)) {
      continue;
    }

    if (isExcluded(rules, entry.path)) {
      out.push(entry.path);
      skipped = entry.dir ? entry.path : skipped;
    }
  }

  return out;
}
