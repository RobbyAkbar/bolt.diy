import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NEVER, NEVER_DNS, mirrorEnv, proxyEnv, sandboxDns } from '../src/egress-env.js';

type Case = { name: string; env: Record<string, string>; valid: boolean; check?: string[] };

const cases = JSON.parse(
  readFileSync(fileURLToPath(new URL('../host/egress-cases.json', import.meta.url)), 'utf8'),
) as Case[];

const PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'NO_PROXY',
  'no_proxy',
];

describe('proxyEnv against the shared fixture', () => {
  it.each(cases)('$name', ({ env, valid, check }) => {
    const out = proxyEnv(env);
    const proxy = check?.find((line) => line.startsWith('internet proxy '));

    if (!valid || !proxy) {
      expect(out).toEqual({});

      return;
    }

    const url = proxy.split(' ')[4];
    const allows = check!.filter((l) => l.startsWith('allow ')).map((l) => l.split(' ')[1]);
    const noProxy = ['localhost', '127.0.0.1', ...new Set(allows)].join(',');

    expect(Object.keys(out).sort()).toEqual([...PROXY_KEYS].sort());
    expect(out.HTTPS_PROXY).toBe(url);
    expect(out.npm_config_https_proxy).toBe(url);
    expect(out.NO_PROXY).toBe(noProxy);
    expect(out.no_proxy).toBe(noProxy);
  });

  it('puts the allowlist into NO_PROXY', () => {
    const out = proxyEnv({
      RAKIT_EGRESS_INTERNET: 'proxy:http://10.0.0.9:3128',
      RAKIT_EGRESS_DNS: '10.0.0.2',
      RAKIT_EGRESS_ALLOW: '10.20.0.0/16, 10.20.5.7:5432',
    });

    expect(out.NO_PROXY).toBe('localhost,127.0.0.1,10.20.0.0/16,10.20.5.7/32');
  });

  it('is empty when the allowlist is invalid even in proxy mode', () => {
    expect(
      proxyEnv({
        RAKIT_EGRESS_INTERNET: 'proxy:http://10.0.0.9:3128',
        RAKIT_EGRESS_DNS: '10.0.0.2',
        RAKIT_EGRESS_ALLOW: '169.254.169.254',
      }),
    ).toEqual({});
  });
});

describe('sandboxDns against the shared fixture', () => {
  it.each(cases)('$name', ({ env, valid, check }) => {
    const dns = check?.find((line) => line.startsWith('dns '));

    expect(sandboxDns(env)).toEqual(valid && dns ? dns.split(' ').slice(1) : undefined);
  });
});

describe('ranges locked to host/egress-rules.sh', () => {
  const script = readFileSync(fileURLToPath(new URL('../host/egress-rules.sh', import.meta.url)), 'utf8');
  const shList = (name: string) => new RegExp(`^${name}='([^']*)'$`, 'm').exec(script)![1].split(' ');

  it('NEVER and NEVER_DNS equal the generator', () => {
    expect(NEVER).toEqual(shList('NEVER'));
    expect(NEVER_DNS).toEqual(shList('NEVER_DNS'));
  });
});

describe('sandboxDns', () => {
  it('prefers RUNTIME_SANDBOX_DNS', () => {
    expect(sandboxDns({ RUNTIME_SANDBOX_DNS: '1.1.1.1, 9.9.9.9', RAKIT_EGRESS_DNS: '10.0.0.2' })).toEqual([
      '1.1.1.1',
      '9.9.9.9',
    ]);
  });

  it('falls back to a valid RAKIT_EGRESS_DNS', () => {
    expect(sandboxDns({ RAKIT_EGRESS_DNS: '10.0.0.2,10.0.0.3' })).toEqual(['10.0.0.2', '10.0.0.3']);
  });

  it('is undefined when nothing is set or RAKIT_EGRESS_DNS is invalid', () => {
    expect(sandboxDns({})).toBeUndefined();
    expect(sandboxDns({ RAKIT_EGRESS_DNS: '127.0.0.1' })).toBeUndefined();
    expect(sandboxDns({ RAKIT_EGRESS_DNS: '10.0.0.300' })).toBeUndefined();
  });

  it('treats a whitespace-only RUNTIME_SANDBOX_DNS as unset', () => {
    expect(sandboxDns({ RUNTIME_SANDBOX_DNS: '   ', RAKIT_EGRESS_DNS: '10.0.0.2' })).toEqual(['10.0.0.2']);
    expect(sandboxDns({ RUNTIME_SANDBOX_DNS: ' , ' })).toBeUndefined();
  });
});

describe('mirrorEnv', () => {
  it('passes package mirrors to containers', () => {
    expect(
      mirrorEnv({ RAKIT_NPM_REGISTRY: 'https://npm.corp.example', RAKIT_PIP_INDEX_URL: 'https://pypi.corp.example/simple' }),
    ).toEqual({ npm_config_registry: 'https://npm.corp.example', PIP_INDEX_URL: 'https://pypi.corp.example/simple' });
    expect(mirrorEnv({ RAKIT_NPM_REGISTRY: 'npm.corp.example' })).toEqual({});
    expect(mirrorEnv({ RAKIT_NPM_REGISTRY: 'https://npm.corp.example x' })).toEqual({});
    expect(mirrorEnv({})).toEqual({});
  });
});
