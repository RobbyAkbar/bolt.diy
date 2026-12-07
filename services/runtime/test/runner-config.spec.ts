import { describe, expect, it } from 'vitest';
import { RunConfigError, parseRunConfig, startOrder, stopOrder } from '../src/runner/rakit-run.js';

const example = {
  version: 1,
  setup: [{ name: 'deps-ui', cwd: 'src/05.WebUI', command: 'test -d node_modules || npm ci --no-audit --no-fund' }],
  processes: [
    { name: 'db', command: 'postgres', port: 5432 },
    { name: 'api', cwd: 'src/04.WebApi', command: 'dotnet run', port: 5080, after: ['db'] },
    { name: 'ui', cwd: 'src/05.WebUI', command: 'dotnet run', port: 5090, after: ['api'], preview: true },
  ],
};

const parse = (o: unknown) => parseRunConfig(JSON.stringify(o));
const proc = (name: string, extra: object = {}) => ({ name, command: 'x', ...extra });
const withProcs = (processes: unknown[]) => ({ version: 1, processes });

describe('parseRunConfig', () => {
  it('accepts the example', () => {
    const c = parse(example);
    expect(c.processes[1].cwd).toBe('/home/project/src/04.WebApi');
    expect(c.processes[0].cwd).toBe('/home/project');
    expect(c.processes[0].readyTimeoutMs).toBe(180_000);
    expect(c.setup[0].timeoutMs).toBe(1_800_000);
    expect(c.setup[0].cwd).toBe('/home/project/src/05.WebUI');
    expect(c.processes[2].preview).toBe(true);
    expect(c.processes[0].after).toEqual([]);
    expect(c.processes[0].env).toEqual({});
  });

  it('honours readyTimeout, setup timeout and env', () => {
    const c = parse({
      version: 1,
      setup: [{ name: 's', command: 'x', timeout: 60 }],
      processes: [proc('a', { readyTimeout: 900, env: { A: 'b' } })],
    });
    expect(c.processes[0].readyTimeoutMs).toBe(900_000);
    expect(c.setup[0].timeoutMs).toBe(60_000);
    expect(c.processes[0].env).toEqual({ A: 'b' });
  });

  const bad: [string, unknown, string][] = [
    ['no version', { processes: [proc('a')] }, 'version'],
    ['version 2', { version: 2, processes: [proc('a')] }, 'version'],
    ['unknown top-level', { ...withProcs([proc('a')]), foo: 1 }, 'foo'],
    ['unknown process field', withProcs([proc('a', { ports: [1] })]), 'ports'],
    ['unknown setup field', { ...withProcs([proc('a')]), setup: [{ name: 's', command: 'x', bar: 1 }] }, 'bar'],
    ['duplicate process name', withProcs([proc('a'), proc('a')]), 'duplicate'],
    ['duplicate across setup', { ...withProcs([proc('a')]), setup: [{ name: 'a', command: 'x' }] }, 'duplicate'],
    ['bad name', withProcs([proc('API')]), 'name'],
    ['no processes', withProcs([]), 'processes'],
    ['11 processes', withProcs(Array.from({ length: 11 }, (_, i) => proc(`p${i}`))), 'processes'],
    ['cwd escapes', withProcs([proc('a', { cwd: '../x' })]), 'cwd'],
    ['absolute cwd', withProcs([proc('a', { cwd: '/etc' })]), 'cwd'],
    ['port too big', withProcs([proc('a', { port: 70000 })]), 'port'],
    ['duplicate port', withProcs([proc('a', { port: 80 }), proc('b', { port: 80 })]), 'port'],
    ['two previews', withProcs([proc('a', { port: 1, preview: true }), proc('b', { port: 2, preview: true })]), 'preview'],
    ['preview without port', withProcs([proc('a', { preview: true })]), 'preview'],
    ['unknown after', withProcs([proc('a', { after: ['nope'] })]), 'nope'],
    ['cycle', withProcs([proc('a', { after: ['b'] }), proc('b', { after: ['a'] })]), 'cycle'],
    ['readyTimeout too big', withProcs([proc('a', { readyTimeout: 901 })]), 'readyTimeout'],
    ['setup timeout too big', { ...withProcs([proc('a')]), setup: [{ name: 's', command: 'x', timeout: 3601 }] }, 'timeout'],
    ['non-string env', withProcs([proc('a', { env: { A: 1 } })]), 'env'],
  ];

  it.each(bad)('rejects %s', (_label, input, token) => {
    expect(() => parse(input)).toThrow(RunConfigError);
    expect(() => parse(input)).toThrow(token);
  });

  it('rejects a process named setup, whose log name is taken', () => {
    expect(() => parse(withProcs([proc('setup')]))).toThrow(/setup.*reserved/);
  });

  it('rejects files over 64 KB', () => {
    const text = JSON.stringify(withProcs([proc('a')])) + ' '.repeat(65_537);
    expect(() => parseRunConfig(text)).toThrow('64 KB');
  });

  it('measures bytes, not characters', () => {
    const text = JSON.stringify(withProcs([proc('a', { env: { A: 'é'.repeat(33_000) } })]));
    expect(text.length).toBeLessThan(65_536);
    expect(() => parseRunConfig(text)).toThrow('64 KB');
  });

  it('rejects bad JSON', () => {
    expect(() => parseRunConfig('{nope')).toThrow('JSON');
  });
});

describe('ordering', () => {
  const c = parse(example);

  it('startOrder', () => {
    expect(startOrder(c)).toEqual(['db', 'api', 'ui']);
    expect(startOrder(c, ['ui'])).toEqual(['db', 'api', 'ui']);
    expect(startOrder(c, ['db'])).toEqual(['db']);
  });

  it('keeps config order for independent processes', () => {
    const i = parse(withProcs([proc('z'), proc('a'), proc('m', { after: ['z'] })]));
    expect(startOrder(i)).toEqual(['z', 'a', 'm']);
  });

  it('stopOrder', () => {
    expect(stopOrder(c)).toEqual(['ui', 'api', 'db']);
    expect(stopOrder(c, ['db'])).toEqual(['ui', 'api', 'db']);
    expect(stopOrder(c, ['api'])).toEqual(['ui', 'api']);
  });
});
