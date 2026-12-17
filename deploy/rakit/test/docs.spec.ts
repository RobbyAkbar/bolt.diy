import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RAKIT_DIR } from './helpers';

const DOCS = ['INSTALL', 'SIZING', 'NETWORK', 'OPERATIONS', 'THREAT-MODEL'];
const EXAMPLE_IPS = new Set(['10.20.5.7', '10.0.0.9', '10.0.0.2', '127.0.0.1']);
const read = (rel: string) => readFileSync(join(RAKIT_DIR, rel), 'utf8');

describe('rakit docs', () => {
  it.each(DOCS)('%s.md exists, has substance and only example addresses', (doc) => {
    const text = read(`docs/${doc}.md`);
    expect(text.length).toBeGreaterThan(500);

    const ips = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
    expect(ips.filter((ip) => !EXAMPLE_IPS.has(ip))).toEqual([]);

    if (doc !== 'OPERATIONS') {
      expect(text).not.toMatch(/microo/i);
    }
  });

  it('every rakit command is documented', () => {
    const all = ['INSTALL', 'OPERATIONS'].map((d) => read(`docs/${d}.md`)).join('\n');

    for (const cmd of [
      'init',
      'preflight',
      'install',
      'verify',
      'upgrade',
      'backup',
      'restore',
      'support-bundle',
      'ca',
    ]) {
      expect(all).toContain(`rakit ${cmd}`);
    }
  });

  it('every rakit.env key is documented', () => {
    const keys = [...read('rakit.env.example').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
    const install = read('docs/INSTALL.md');
    expect(keys.length).toBeGreaterThan(30);

    for (const k of keys) {
      expect(install).toContain(k);
    }
  });

  it('the README indexes every doc and the owner checklist is in place', () => {
    const readme = read('README.md');

    for (const d of DOCS) {
      expect(readme).toContain(`docs/${d}.md`);
    }

    expect(read('docs/OPERATIONS.md')).toContain('Owner acceptance checklist');
  });
});
