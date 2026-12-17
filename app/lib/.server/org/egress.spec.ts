import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeEgress, NEVER, NEVER_DNS, parseEgress, type EgressConfig } from './egress';

type Case = {
  name: string;
  env: Record<string, string>;
  valid: boolean;
  check?: string[];
  error?: string;
};

// The shared fixture locks this parser to host/egress-rules.sh and the runtime parser.
const cases: Case[] = JSON.parse(
  readFileSync(resolve(process.cwd(), 'services/runtime/host/egress-cases.json'), 'utf8'),
);

function toCheck(config: EgressConfig): string[] {
  const internet =
    typeof config.internet === 'string'
      ? `internet ${config.internet}`
      : `internet proxy ${config.internet.host} ${config.internet.port} ${config.internet.proxy}`;

  return [
    internet,
    ...(config.dns.length ? [`dns ${config.dns.join(' ')}`] : []),
    ...config.allow.map((e) => `allow ${e.cidr} ${e.port ?? '-'}`),
  ];
}

describe('parseEgress against the shared fixture', () => {
  it('has the fixture', () => expect(cases.length).toBeGreaterThanOrEqual(21));

  it.each(cases)('$name', (c) => {
    const result = parseEgress(c.env);

    if (c.valid) {
      expect('config' in result && toCheck(result.config)).toEqual(c.check);
    } else {
      expect('error' in result && result.error).toContain(c.error);
    }
  });
});

describe('ranges locked to services/runtime/host/egress-rules.sh', () => {
  const script = readFileSync(resolve(process.cwd(), 'services/runtime/host/egress-rules.sh'), 'utf8');
  const sh = (name: string) => new RegExp(`^${name}='([^']*)'$`, 'm').exec(script)![1];

  it('step 4 (PRIVATE) is the generator BLOCKED4 list', () => {
    expect(describeEgress({ internet: 'on', dns: [], allow: [] })[3].what).toBe(sh('BLOCKED4'));
  });

  it('NEVER and NEVER_DNS equal the generator', () => {
    expect(NEVER).toEqual(sh('NEVER').split(' '));
    expect(NEVER_DNS).toEqual(sh('NEVER_DNS').split(' '));
  });
});

describe('describeEgress', () => {
  it('step 2 without RAKIT_EGRESS_DNS names the host default resolvers, runc only (Kata has none)', () => {
    expect(describeEgress({ internet: 'on', dns: [], allow: [] })[1].what).toBe('host default resolvers (runc only)');
  });

  const steps = (config: EgressConfig) => describeEgress(config).map((r) => r.step);

  it('lists steps 1 to 5 in order and opens the internet in mode on', () => {
    const result = parseEgress({ RAKIT_EGRESS_ALLOW: '10.20.5.7:5432' });
    const rules = describeEgress((result as { config: EgressConfig }).config);

    expect(rules.map((r) => r.step)).toEqual([1, 2, 3, 4, 5]);
    expect(rules[0].action).toBe('reject');
    expect(rules[2]).toMatchObject({ action: 'accept', what: '10.20.5.7/32:5432' });
    expect(rules[3].action).toBe('reject');
    expect(rules[4]).toMatchObject({ action: 'accept' });
  });

  it('closes the internet in mode off and in proxy mode', () => {
    expect(steps({ internet: 'off', dns: ['10.0.0.2'], allow: [] })).toEqual([1, 2, 3, 4, 5]);
    expect(describeEgress({ internet: 'off', dns: ['10.0.0.2'], allow: [] })[4].action).toBe('reject');

    const proxy = { proxy: 'http://10.0.0.9:3128', host: '10.0.0.9', port: 3128 };
    const rules = describeEgress({ internet: proxy, dns: ['10.0.0.2'], allow: [] });

    expect(rules[2].what).toContain('10.0.0.9:3128');
    expect(rules[4].action).toBe('reject');
  });
});
